# AI Gateway — Architecture

Единый прокси-сервер для проксирования AI-запросов из всех приложений компании к внешним AI-провайдерам (на старте — fal.ai, в перспективе — Replicate и другие).

---

## 1. Цели и не-цели

### Цели

- Единая точка входа для всех AI-запросов из приложений и бэкендов компании.
- Прозрачное проксирование запросов в fal.ai без потери гибкости (поддержка любых моделей и любого формата `input`).
- Аутентификация:
  - **Мобильные приложения** — через Firebase JWT (с полной валидацией подписи RS256 через JWKS Google).
  - **Бэкенды компании** — через наши API-ключи (формат `agw_live_*`).
- Авторизация — whitelist проектов в Postgres.
- Учёт использования: какой проект, какую модель, сколько раз, сколько потратил.
- Загрузка изображений — через fal storage (без собственного хранилища).
- **Pricing и billing reconciliation — operator-curated manual workflow** (MVP):
  - Pricing updates через CSV import (`pnpm sync:pricing-from-csv`), operator скачивает invoice с fal dashboard.
  - Daily reconciliation через operator CLI (`pnpm reconcile:enter-manual <date> <fal-billed-usd>`) сравнивает с ClickHouse-агрегатом.
  - **Не** automated cron sync — Stage 9 C4 discovery показала, что fal не экспонирует структурированные Pricing/Usage API. Автоматизация возвращается когда fal экспонирует API (TODO #40). Detail в §8.1 / §8.4.
- Архитектурная заготовка под добавление других провайдеров (Replicate и т.д.) без существенного рефакторинга.

### Не-цели (на старте)

- Унифицированный API над разными провайдерами. Мы явно указываем провайдера в каждом запросе.
- Хранение результатов генерации (URL fal.ai возвращаем клиенту как есть).
- Собственное файловое хранилище (R2 / S3). Используем fal storage.
- Стриминг статуса задач (SSE). Только polling.
- Webhook-приём от fal.ai. Метрики считаем по факту опроса клиентом + добиваем фоновым воркером.
- Веб-админка. На MVP — прямой SQL-доступ + Grafana.
- Staging-окружение. Будет добавлено позже на отдельный VPS.
- Firebase App Check. Отложено, решение принять позже.
- Sub-keys per project в fal.ai. На старте — один общий ключ, разделение биллинга по проектам делает наша статистика.

---

## 2. Стек технологий

| Слой | Технология | Версия | Обоснование |
|---|---|---|---|
| Язык | TypeScript | 5.6+ | Типизация, экосистема |
| Runtime | Node.js | 22 LTS | Стабильная LTS, отличный async I/O |
| Web framework | Fastify | 5.x | Быстрый, нативная поддержка стриминга |
| Менеджер пакетов | pnpm | 9.x | Скорость, workspaces |
| Линтер/форматтер | Biome | 1.9+ | Один инструмент, быстрый |
| Тесты | Vitest | 2.x | Быстрый, ESM-нативный |
| Контейнеризация | Docker + Compose | — | Стандарт |
| OLTP БД | Postgres | 16 | Проекты, pricing, API-ключи |
| ORM | Drizzle ORM | latest | Type-safe, без кодогенерации |
| Аналитическая БД | ClickHouse | 24.x | Логи запросов, статистика |
| Кэш / rate limit | Redis | 7.x | JWT-кэш, API-key-кэш, rate limit |
| CDN / WAF | Cloudflare | — | DDoS, SSL |
| Мониторинг | Prometheus + Grafana | — | Метрики и дашборды |
| Ошибки | Sentry | — | Один проект для gateway+worker |
| ОС | Ubuntu | 24.04 LTS | — |

### Запрещено / не используем

- Express — только Fastify.
- node-fetch, axios — нативный `fetch` Node.js 22 или `undici`.
- **Fal клиенты (`@fal-ai/client`, `fal-client` python).** Используем чистый HTTP через `fetch`. Прокси должен быть прозрачным и иметь полный контроль над запросами.
- **Hetzner Managed Postgres не существует.** Postgres в Docker на VPS. При росте — миграция на Ubicloud или Neon.
- Собственное файловое хранилище (R2/S3) на старте. Файлы — в fal storage.
- Синхронные fs-операции в hot path.
- `any` без TODO-комментария.

---

## 3. Высокоуровневая архитектура

```
┌─────────────────────────────────────────────────────────────┐
│  Мобильные клиенты (Firebase JWT)                           │
│  Бэкенды компании  (API-ключ agw_live_*)                    │
└─────────────────────────────────────────────────────────────┘
                          │ HTTPS
                          ▼
┌─────────────────────────────────────────────────────────────┐
│                   Cloudflare (DNS / DDoS / SSL)             │
└─────────────────────────────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────────┐
│  Gateway (Fastify, Node.js, TypeScript)                     │
│  • Auth: JWT (Firebase) ИЛИ API-key (наш)                   │
│  • Whitelist check                                          │
│  • Rate limiting                                            │
│  • Proxy logic (Provider abstraction)                       │
│  • Image upload → fal storage                               │
│  • Stats emission                                           │
└──────┬──────────┬──────────┬───────────────────────────────┘
       │          │          │
       ▼          ▼          ▼
   ┌──────┐  ┌────────┐ ┌──────────┐
   │Redis │  │Postgres│ │ClickHouse│
   └──────┘  └────────┘ └──────────┘
                          ▲
                          │ батчевая запись
                          │
┌─────────────────────────────────────────────────────────────┐
│  Worker (отдельный процесс)                                 │
│  • Флаш статистики в ClickHouse                             │
│  • Опрос висящих job'ов в fal.ai                            │
│  • Sync прайс-листа fal.ai (раз в сутки)                    │
│  • Сверка биллинга через fal Usage API (раз в сутки)        │
└─────────────────────────────────────────────────────────────┘
                          │
                          ▼
              ┌─────────────────────────┐
              │  fal.ai                 │
              │  • Queue API            │
              │  • Storage API (HTTP)   │
              │  • Pricing API          │
              │  • Usage API            │
              └─────────────────────────┘
```

---

## 4. Структура монорепо

pnpm workspaces. Пакеты в `packages/`.

```
/
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── biome.json
├── docker-compose.yml          # локальная разработка
├── docker-compose.prod.yml     # production
├── .env.example
├── ARCHITECTURE.md
├── CLAUDE.md
│
├── packages/
│   ├── shared/                 # типы, схемы, ошибки — без инфраструктуры
│   ├── core/                   # бизнес-логика с инфраструктурой
│   │   └── src/
│   │       ├── services/       # бизнес-логика (JWT, API-key, pricing, ...)
│   │       ├── repositories/   # доступ к Postgres/ClickHouse
│   │       ├── providers/      # клиенты внешних провайдеров (fal.ai HTTP)
│   │       └── jobs/           # worker-job'ы + Scheduler (flush-stats, poll-stale-jobs, reconcile-from-manual, sync-fal-pricing-from-csv)
│   ├── gateway/                # тонкий HTTP-слой
│   │   └── src/
│   │       ├── routes/         # тонкие handlers (≤30 строк)
│   │       ├── plugins/        # auth, rate-limit, error
│   │       └── config.ts       # env-парсинг через Zod
│   └── worker/                 # тонкий фоновый слой (job-логика и Scheduler живут в core/src/jobs/)
│       └── src/
│           ├── index.ts        # entry point + graceful shutdown
│           ├── config.ts       # env-парсинг через Zod
│           ├── di.ts           # composition root (wires core jobs + Scheduler)
│           └── metrics-server.ts  # /metrics side-port (Stage 11)
│
├── migrations/
│   ├── postgres/
│   └── clickhouse/
│
├── scripts/                    # операционные скрипты (CLI, миграции CH)
│   ├── create-api-key.ts
│   ├── seed-dev.ts
│   ├── sync-pricing-from-csv.ts
│   ├── reconcile-enter-manual.ts
│   └── migrate-clickhouse.ts
│
└── ops/
    ├── grafana/
    ├── prometheus/
    ├── alertmanager/
    ├── caddy/                  # reverse proxy (Caddy + auto-LE), НЕ nginx
    └── scripts/                # up / down / deploy / backup-*
```

### 4.1 Иерархия пакетов

Жёсткое слоение без циклов:

```
shared ──► core ──► gateway
                └─► worker
```

- **`shared`** — pure-TS типы, Zod-схемы, error-классы. Зависимостей на инфраструктуру (Postgres, Redis, ClickHouse, HTTP-клиенты) **нет**. Любая утилита, требующая сетевого/IO-доступа, идёт в `core`.
- **`core`** — бизнес-логика и доступ к инфраструктуре: сервисы (`JwtService`, `ApiKeyService`, `PricingService`, `StorageService`, ...), репозитории (Drizzle ORM + Postgres, `@clickhouse/client`), провайдеры (HTTP-клиент fal.ai). Не знает про HTTP-фреймворк и cron.
- **`gateway`** — тонкий HTTP-слой на Fastify: `routes/`, `plugins/`, `config.ts`. Импортирует сервисы из `core`. Никакого SQL, никаких `fetch` к внешним провайдерам — только через `core`.
- **`worker`** — тонкий фоновый слой: `jobs/`, `scheduler.ts`, `index.ts`. Импортирует те же сервисы/репозитории/провайдеры из `core`. Никакой бизнес-логики внутри `jobs/` — только оркестрация: получить зависимости, вызвать сервис, обработать результат.

`gateway` не знает про `worker` и наоборот, оба знают только про `core`. Это даёт переиспользование бизнес-логики, упрощает тестирование и оставляет возможность независимо масштабировать процессы.

### 4.2 `scripts/`

Операционные инструменты в виде workspace-пакета `@ai-gateway/scripts` для управления зависимостями (`@ai-gateway/core`, `zod`, `tsx`). **Не попадают** в Docker-образы `gateway` / `worker` (исключены через `.dockerignore`). Запускаются с машины разработчика или с CI-раннера из корня репозитория:

```bash
pnpm tsx scripts/create-api-key.ts --project-id <uuid> --label <label>
pnpm tsx scripts/migrate-clickhouse.ts
```

Зависимости и правила:

- `tsx` — в корневом `devDependencies`.
- Скрипты импортируют только из workspace-пакетов (`@ai-gateway/shared`, при необходимости — общие утилиты подключения к БД).
- Никаких бизнес-фич в `scripts/`: только тонкие обёртки над сервисами/репозиториями или одноразовые операции (миграции, бэкфилы).
- Конфигурация — через те же env-переменные и `config.ts`, что и приложения. Никаких параллельных способов чтения env.

---

## 5. Модель данных

### 5.1 Postgres (OLTP)

#### `projects` — whitelist проектов

```sql
CREATE TABLE projects (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  firebase_aud    TEXT UNIQUE,                    -- NULL если только server-to-server
  status          TEXT NOT NULL DEFAULT 'active', -- active | disabled
  fal_api_key     TEXT,                           -- NULL → используем default из env
  rate_limit_rpm  INT,                            -- override default rate limit
  notes           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_projects_firebase_aud
  ON projects(firebase_aud) WHERE firebase_aud IS NOT NULL;
```

#### `api_keys` — наши API-ключи для бэкендов

```sql
CREATE TABLE api_keys (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id   UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key_hash     TEXT NOT NULL UNIQUE,    -- sha256(plaintext_key)
  key_prefix   TEXT NOT NULL,           -- 'agw_live_abc12' для отображения
  label        TEXT NOT NULL,           -- 'cleaner-pro-backend-prod'
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ              -- soft delete
);

CREATE INDEX idx_api_keys_hash ON api_keys(key_hash) WHERE revoked_at IS NULL;
CREATE INDEX idx_api_keys_project ON api_keys(project_id);
```

Формат ключа: `agw_live_<32_chars_base62>`. Полный ключ показываем при создании **один раз**.

#### `pricing` — цены моделей

Заполняется оператором через CSV-импорт (`pnpm sync:pricing-from-csv`, Stage 9). Колонка `source`: `'auto'` (строки из CSV-импорта) vs `'manual'` (ручной override, который импорт никогда не трогает). Автосинк из fal Pricing API отложен — fal его не экспонирует (TODO #40).

```sql
CREATE TABLE pricing (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider        TEXT NOT NULL,
  model           TEXT NOT NULL,
  unit            TEXT NOT NULL,                 -- 'image' | 'megapixel' | 'second' | 'token'
  unit_price_usd  NUMERIC(12, 8) NOT NULL,
  source          TEXT NOT NULL DEFAULT 'auto',  -- 'auto' | 'manual'
  effective_from  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notes           TEXT,
  UNIQUE(provider, model, effective_from)
);

CREATE INDEX idx_pricing_lookup
  ON pricing(provider, model, effective_from DESC);
```

#### `requests` — метаданные запросов для отслеживания статуса

```sql
CREATE TABLE requests (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          UUID NOT NULL REFERENCES projects(id),
  provider            TEXT NOT NULL,
  model               TEXT NOT NULL,
  external_id         TEXT,                                       -- провайдер's request_id
  status              TEXT NOT NULL,
  auth_source         TEXT NOT NULL,                              -- 'jwt' | 'api_key'
  status_url          TEXT NOT NULL,                              -- от fal как есть, не реконструируем
  response_url        TEXT NOT NULL,                              -- от fal как есть
  provider_metadata   JSONB NOT NULL DEFAULT '{}'::jsonb,         -- резерв под провайдер-специфику
  metric_emitted_at   TIMESTAMPTZ,                                -- single-emit guard (см. §11.2)
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at        TIMESTAMPTZ,
  last_polled_at      TIMESTAMPTZ
);

CREATE INDEX idx_requests_status
  ON requests(status) WHERE status IN ('queued', 'in_progress');
CREATE INDEX idx_requests_project
  ON requests(project_id, created_at DESC);
CREATE INDEX idx_requests_external_id ON requests(external_id);
```

**О колонках**:
- `status_url` / `response_url` — explicit TEXT NOT NULL, потому что обе обязательны для poll/result flow и используются на каждом запросе. Хранение в JSONB означало бы лишнюю валидацию-на-чтении и потерю типизации. **Для fal никогда не реконструируем URL сами**: fal канонизирует app_id (`fal-ai/flux/dev` → `fal-ai/flux`), и наш реконструированный URL может вернуть 405. Подробности — `docs/fal-api-notes.md`.

  **Исключение — Pika.** Правило выше специфично для fal и его канонизации. Pika в ответе на submit отдаёт **только `id`**: ни `status_url`, ни `response_url` нет нигде в её схеме. Поэтому `PikaQueueProvider` конструирует `${base}/v1/media/jobs/{id}` и `.../content` — другого варианта нет. Колонки при этом остаются NOT NULL и заполняются сконструированными значениями, так что poll/result-путь и Stage 8 sweeper не знают о разнице. Проверка `assertSameOrigin` на сохранённом URL сохранена: она больше не защищает от враждебного ответа провайдера, но по-прежнему ловит испорченную или подменённую строку в `requests`. Подробности — `docs/pika-api-notes.md`.

- `provider` — TEXT. Значения ограничены на уровне приложения (`QUEUE_PROVIDER_LABELS` в `core/providers/registry.ts`), а не CHECK-констрейнтом: добавление провайдера не должно требовать миграции, а тип уже enforced Zod'ом на границе HTTP и TypeScript'ом внутри. Диспатч — `ProviderRegistry`; и route, и worker-sweeper выбирают клиента **по `provider` строки**, а не по чему-либо из запроса.

- `provider_charge_micro_usd` / `provider_billing_state` / `billing_attempts` / `billing_next_attempt_at` — авторитетная стоимость, которую провайдер сообщает **инлайном** на терминальном poll (Pika; у fal NULL — её точная цена приходит отдельным billing-events API). `0` здесь — реальная сумма, а не «нет данных»: читать надо `provider_billing_state`, а не `IS NULL`. Состояния `pending` / `unavailable` недолговечны, поэтому нужны счётчик попыток и время следующей — булев `billed_synced_at` лестницу повторов выразить не может. Дочитывает `PikaBillingSettleJob`.
- `provider_metadata` — JSONB-карман для всего, что специфично провайдеру и не нужно типизированно (логи, queue_position, и т.п. при добавлении Replicate / других provider'ов). На MVP пустой объект.
- `metric_emitted_at` — NULL до первого emit, NOW() после. Защита от двойного emit между `/v1/queue/status` route'ом и Stage 8 sweeper'ом. Single-writer pattern через atomic `UPDATE ... WHERE metric_emitted_at IS NULL RETURNING id` (см. §11.2).

#### `billing_reconciliation` — результат ручной сверки (operator CLI) с ClickHouse-агрегатом

Заполняется оператором через `pnpm reconcile:enter-manual` (Stage 9 — fal не экспонирует Usage API). Shape соответствует миграции `0003`:

```sql
CREATE TYPE drift_level AS ENUM ('silent', 'moderate', 'significant', 'critical');

CREATE TABLE billing_reconciliation (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  period_date          DATE NOT NULL UNIQUE,
  fal_billed_usd       NUMERIC(14, 4) NOT NULL,   -- fal invoice total, введён оператором
  gateway_recorded_usd NUMERIC(14, 4) NOT NULL,   -- ClickHouse-агрегат нашей записанной стоимости
  drift_percent        NUMERIC(8, 4),             -- NULL когда fal_billed=0, а gateway>0
  drift_level          drift_level NOT NULL,        -- silent | moderate | significant ('critical' зарезервирован, reconcile использует 3 уровня)
  orphan_count         INTEGER NOT NULL DEFAULT 0,
  details              JSONB NOT NULL DEFAULT '{}', -- { source, entered_at, cli_version?, operator_note?, history?[] }
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- NB: updated_at пока нет (TODO #35).
```

### 5.2 ClickHouse (аналитика)

#### `_migrations` — трекинг применённых миграций

```sql
CREATE TABLE _migrations (
  name       String,
  applied_at DateTime DEFAULT now()
)
ENGINE = MergeTree
ORDER BY applied_at;
```

Миграции — `.sql` файлы в `migrations/clickhouse/` с timestamp-prefix именами (`0000_*.sql`, `0001_*.sql`, ...). Раннер — `packages/core/src/clickhouse/migrate.ts`: создаёт `_migrations` если нет, читает файлы, фильтрует уже применённые по `name`, выполняет multi-statement (split по `--> statement-breakpoint`, как у Drizzle для консистентности), INSERT в `_migrations` сразу после успеха. ClickHouse не имеет настоящих транзакций — если `INSERT _migrations` упадёт после успешной миграции, повторный запуск увидит схему уже применённой и попытается ещё раз. На MVP принимаем (миграции idempotent через `IF NOT EXISTS`).

#### `request_events`

```sql
CREATE TABLE request_events (
  ts                  DateTime64(3) DEFAULT now64(3),
  project_id          String,
  project_name        String,
  provider            LowCardinality(String),
  model               String,
  endpoint            LowCardinality(String),
  status              LowCardinality(String),
  http_status         UInt16,
  latency_ms          UInt32,
  request_bytes       UInt32,
  response_bytes      UInt32,
  num_images_input    UInt16 DEFAULT 0,
  num_images_output   UInt16 DEFAULT 0,
  cost_usd            Nullable(Decimal(12, 6)),
  cost_unit           LowCardinality(String),
  is_unpriced         UInt8,
  auth_source         LowCardinality(String),    -- 'jwt' | 'api_key'
  fal_request_id      String,
  error_code          LowCardinality(String) DEFAULT '',
  error_message       String DEFAULT ''
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (project_id, ts);
```

### 5.3 Redis (горячий слой)

| Ключ | Тип | TTL | Назначение |
|---|---|---|---|
| `jwt:{token_hash}` | String (JSON) | до `exp` JWT | Кэш результата валидации JWT |
| `apikey:{key_hash}` | String (JSON) | 60s | Кэш валидации API-ключа |
| `project:{id}` | String (JSON) | 60s | Кэш записи проекта |
| `pricing:{provider}:{model}` | String (JSON) | 5 min | Кэш positive цены модели |
| `pricing:unpriced:{provider}:{model}` | String (literal `null`) | 60s | Negative cache — модель отсутствует в `pricing`. На транзит unpriced → priced ключ удаляется в `PricingService.getPrice` (см. §8.2). |
| `fal:storage:token` | String (JSON) | ~50 min | Токен для загрузки в fal storage |
| `ratelimit:{project_id}` | Sorted Set | sliding 60s | Rate limit per project |
| `stats:buffer` | List | — | Буфер `RequestEvent` (JSON), `LPUSH` от gateway (awaitable, 50ms timeout, swallow на overflow/dead Redis), `LPOP COUNT` батчами от worker. Overflow guard: `LLEN >= 100000` → drop + `stats_emit_failed_total{reason='buffer_overflow'}`. |

---

## 6. API контракты

Префикс `/v1`. Body — JSON.

### 6.1 Аутентификация

Заголовок: `Authorization: Bearer <token>`.

- Токен начинается с `agw_live_` или `agw_test_` → API-ключ.
- Иначе → Firebase JWT.

### 6.2 Submit job

```
POST /v1/queue/submit
Authorization: Bearer <jwt | api-key>
Content-Type: application/json

{
  "provider": "fal",
  "model": "fal-ai/hidream-o1-image/edit",
  "input": {
    "prompt": "...",
    "reference_image_urls": ["https://v3b.fal.media/files/..."]
  }
}
```

**Ответ (202):**
```json
{
  "request_id": "uuid",
  "status": "queued",
  "status_url": "/v1/queue/status/uuid",
  "result_url":  "/v1/queue/result/uuid"
}
```

**Внутренняя бухгалтерия**: на submit мы сохраняем в `requests` table:
- `id` — наш UUID (показываем клиенту в `request_id`)
- `external_id` — UUID от fal (его `request_id` в ответе)
- `status_url` / `response_url` — TEXT NOT NULL columns. URL'ы, которые fal вернул, хранятся как есть (см. §5.1).
- `provider_metadata` — JSONB-карман на резерв (пустой объект на MVP).

**Resolve `apiKey`**: `apiKey = project.fal_api_key ?? config.FAL_API_KEY`. `FAL_API_KEY` обязателен в env (`z.string().min(1)`); без него процесс не стартует. Per-project override через `projects.fal_api_key` — опциональный (см. §12 и §16, вопрос 2).

### 6.3 Get status

```
GET /v1/queue/status/:request_id
Authorization: Bearer <jwt | api-key>
```

### 6.4 Get result

```
GET /v1/queue/result/:request_id
```

Возвращает то, что вернул fal.ai, или `425 Too Early` если не готово.

### 6.5 Upload image

```
POST /v1/images/upload
Authorization: Bearer <jwt | api-key>
Content-Type: multipart/form-data; boundary=...

--boundary
Content-Disposition: form-data; name="file"; filename="cat.png"
Content-Type: image/png

<binary>
--boundary--
```

**Ограничения** (strict-by-default via `@fastify/multipart`):
- `fileSize`: 20 MB
- `files`: ровно 1
- `fields`: 0 (никаких дополнительных form-полей)
- `parts`: 1 (только сам файл, без preamble частей)

Превышение любого лимита → 400 `VALIDATION`.

**Ответ (200):**
```json
{
  "url": "https://v3b.fal.media/files/b/abc/wJbSBRDpeos1K3eQJLcnn.bin",
  "provider": "fal"
}
```

Прокси:
1. Парсит multipart (1 file part, не больше).
2. MIME-валидация **по magic bytes** (`file-type` библиотека) — Content-Type заголовок клиента игнорируется. Allowlist: `image/jpeg`, `image/png`, `image/webp`.
3. Получает storage-токен (Redis-кэш, см. §9.4).
4. POST'ит multipart в `{base_url}/files/upload` с `Authorization: Bearer <token>`.
5. Возвращает `access_url` клиенту как `url`.

**Внутренняя бухгалтерия**: на MVP мы НЕ персистим upload references в Postgres. fal storage сам управляет lifecycle. Эмитим только метрики (см. §11.2).

**Ошибки**:
- 400 `VALIDATION` — multipart нарушен / extra fields / wrong MIME (по magic bytes). Reason в `cause` для логов, не в response code.
- 401 `AUTH_FAILED` / 403 `FORBIDDEN` — стандартные auth-failures.
- 500 `PROVIDER_AUTH_FAILED` — fal отклонил наш ключ или token.
- 502 `PROVIDER_UNAVAILABLE` — fal storage upstream 5xx.
- 504 `TIMEOUT` — token-issue или upload вышел за wall-time.

### 6.6 Stats

`GET /v1/stats/me?period=<24h|7d|30d>` — per-project usage
summary over a sliding time window ending at request time.
Stage 10 ships this endpoint; subsequent stages add per-model
deep dives + admin views.

#### Request contract

  - **Auth**: standard auth-plugin scope. Both Firebase JWT
    (mobile clients) and `agw_live_*` API key (backends)
    accepted. `request.authContext.project.id` is the source
    of truth for "whose data."
  - **Query param `period`**: Zod enum `'24h' | '7d' | '30d'`.
    Default `'24h'` when omitted. **Sliding window** (not
    calendar-bounded):
      - `24h` → `[now - 24h, now)`
      - `7d`  → `[now - 7 days, now)`
      - `30d` → `[now - 30 days, now)`
    Sliding matches "what's my usage RIGHT NOW" mental model
    and avoids edge-case math at UTC-midnight boundaries.
    JSDoc on the route + service pins this — do NOT confuse
    with the `reconcile-enter-manual` job which is
    calendar-bounded UTC (different concern, see §8.4).
  - **Malformed period** (`?period=foo`, `?period=24`, missing
    value): 400 `ValidationError` from the Zod schema. The
    error envelope follows §10.5.

#### Response shape

`Content-Type: application/json`. All money strings are
Decimal-stringified, never JS floats. snake_case top-level
fields. Sample:

```json
{
  "period": "24h",
  "period_start_utc": "2026-05-19T15:00:00.000Z",
  "period_end_utc":   "2026-05-20T15:00:00.000Z",
  "totals": {
    "request_count": 1234,
    "by_status": {
      "completed": 1100,
      "failed":    130,
      "timeout":   4
    },
    "total_cost_usd": "12.3400",
    "unpriced_count": 7
  },
  "by_model": [
    { "model": "fal-ai/flux/dev",      "request_count": 800, "total_cost_usd": "8.0000", "unpriced_count": 0 },
    { "model": "fal-ai/flux/schnell",  "request_count": 200, "total_cost_usd": "0.6000", "unpriced_count": 2 },
    { "model": "other",                "request_count": 234, "total_cost_usd": "3.7400", "unpriced_count": 5 }
  ],
  "rate_limit": {
    "current_rpm": 7,
    "limit_rpm": 60
  }
}
```

Field semantics (load-bearing):

  - `period_start_utc` / `period_end_utc` — anchor the
    operator's view of WHICH window the numbers cover.
    Always ISO-8601 UTC with millisecond precision. Stable
    across the response for the duration of the cache TTL
    (60s) — see §6.6 caching below.
  - `totals.request_count` — count of `request_events` rows
    in the period for THIS project. Excludes `queued` /
    `in_progress` (non-terminal); includes `completed` +
    `failed` + `timeout` (terminal, billable).
  - `totals.by_status` — same set, broken out. Sum of values
    in `by_status` equals `request_count` exactly.
  - `totals.total_cost_usd` — `SUM(cost_usd)` over the
    period. **NULL values (is_unpriced=1) are excluded from
    the sum** — they have no cost to add. ClickHouse `SUM`
    skips NULL natively (decision G).
  - `totals.unpriced_count` — `SUM(is_unpriced)` for the
    period. Visibility into how many events couldn't be
    priced (because pricing for that model wasn't in the
    table at request time). Operators investigate spikes via
    SQL on `request_events`.
  - `by_model[]` — top **10 models by `request_count`**, plus
    an aggregate `model: "other"` row that rolls up everything
    beyond top 10. **Ranking is by request_count, NOT
    cost_usd** — JSDoc pins this; cost-based ranking is
    out of scope for Stage 10. `cost_usd` is inline per entry
    for operator visibility, not a sort key.
  - `rate_limit.current_rpm` — current sliding-window count
    of requests for this project. **Includes the current
    `/v1/stats/me` call itself** — the rate-limit plugin
    runs before this handler, so the consume() entry for
    THIS request is already in the ZSET when readOnlyCheck
    reads it. Operator sees "8/60 RPM" which IS reality
    (their current usage including this fetch). JSDoc
    inline comment + RateLimitService.readOnlyCheck JSDoc
    pin this.
  - `rate_limit.limit_rpm` — effective per-minute limit
    (`projects.rate_limit_rpm ?? DEFAULT_RPM`).

#### Caching

Single Redis key per (project_id, period) tuple:

```
Key:   stats:{projectId}:{period}
Type:  STRING (JSON-encoded response body)
TTL:   60 seconds
```

Cache-miss path: query ClickHouse + readOnlyCheck → assemble
response → SET with 60s TTL → return. Cache-hit path: just
return the cached JSON. Stale-up-to-60s is the documented
acceptable bound (decision B); operators see this latency
explained in `docs/operator-runbook.md` §"Why stats may seem
outdated."

Why no per-event invalidation: events arrive at ~1k RPS in
worst case; invalidating the cache on every write would
turn the cache into a write-amplifier with worse hit rate
than a simple TTL. The 60s bound matches the dashboard
refresh cadence operators actually use (Stage 11 Grafana).

#### Performance

ClickHouse `request_events` is partitioned `PARTITION BY
toYYYYMM(ts)` and sorted `ORDER BY (project_id, ts)` (see
§5.2). The stats query:

```sql
SELECT status, model,
       count() AS request_count,
       sum(cost_usd) AS total_cost_usd,
       sum(is_unpriced) AS unpriced_count
FROM request_events
WHERE project_id = {projectId:String}
  AND ts >= {startDate:DateTime64(3)}
  AND ts <  {endDate:DateTime64(3)}
GROUP BY status, model
ORDER BY request_count DESC
LIMIT 1000;
```

hits at most 2 monthly partitions (most often 1 — 24h and
7d always within one month; 30d crosses a boundary ~once
per month). The per-partition primary-key prefix
(`project_id, ts`) means filter + range scan is O(log N)
per partition. Expected p95 query latency: **< 100ms** at
30M rows/month total. The Stage 11 SLO will be `< 500ms p99`
once dashboards are in place.

`LIMIT 1000` is a safety cap — operator-facing projects
have ≤ 100 distinct models in practice, and the JS
aggregation downstream takes top 10 anyway. The cap defends
against a pathological project with thousands of models
crashing the response builder.

#### Aggregation in JS

ClickHouse returns rows grouped by `(status, model)`. The
service aggregates in two passes:

  1. **Totals pass**: sum request_count, by_status, total_cost_usd,
     unpriced_count across all rows. Decimal arithmetic via
     `decimal.js`.
  2. **By-model pass**: group rows by `model` (folding status
     dimension), sort by request_count DESC, take top 10,
     roll the rest into `model: "other"` with summed counters.

Sort + slice happens in JS for two reasons: (a) JS handles
Decimal cleanly (CH `sum(Decimal)` is fine, but we add
multiple sums per model in JS to roll up), (b) we may add
per-status filtering / display options in future Stages
without re-querying.

#### Metric emission

Per `/v1/stats/me` call:

  - `gateway_stats_requests_total{period, auth_source}` —
    counter. Bounded labels: `period ∈ {24h, 7d, 30d}`,
    `auth_source ∈ {jwt, api_key}` (8 distinct series total,
    well within cardinality budget).
  - `gateway_stats_cache_hits_total{period}` — counter,
    incremented when the response comes from cache. The
    cache-miss rate (`gateway_stats_requests_total -
    gateway_stats_cache_hits_total`) is the load on
    ClickHouse from this endpoint.

No histogram for request latency yet — Stage 11 adds the
generic `gateway_request_duration_seconds` on the response
path which covers this route alongside others.

### 6.7 Health

```
GET /health        # liveness
GET /health/ready  # readiness
```

### 6.8 Admin usage export

```
GET /v1/admin/usage?firebase_aud=<aud>&from=<date>&to=<date>
X-Admin-Key: <ADMIN_API_KEY>
```

Кросс-проектная выгрузка использования и расходов. **Единственный
эндпоинт в системе, читающий данные более чем одного проекта.**

- `firebase_aud` — **необязателен**. Указан → один проект. Опущен → все
  проекты (случай «один ключ на все приложения»). Отдельного эндпоинта
  для списка проектов нет специально: агрегатору, который должен сперва
  перечислить приложения, иначе неоткуда взять их идентификаторы.
- `from` / `to` — обязательны, полуинтервал `[from, to)` в UTC. Принимается
  как календарная дата (`2026-09-01` → полночь UTC), так и полный ISO-8601.
  Голая дата нормализуется явно: `new Date('2026-09-01T00:00:00')` без `Z`
  трактуется как ЛОКАЛЬНОЕ время, и без нормализации окно молча съезжало бы
  на смещение сервера.
- Максимальное окно — 366 дней. Ограничение не про нагрузку на ClickHouse
  (`request_events` отсортирована по `(project_id, ts)` и партиционирована
  помесячно), а про синхронный HTTP-ответ: неограниченный диапазон
  приглашает запрос, который не уложится в 20-секундный таймаут и вернёт
  5xx вместо ответа.

#### Авторизация — отдельный скоуп, отдельный заголовок

Роут монтируется **соседним** Fastify-скоупом, а не внутри `/v1`, и не
подключает ни `authPlugin`, ни `rateLimitPlugin`. Причина в инварианте, на
который опирается весь остальной код: `request.authContext.project` — это
единственный проект, к которому запрос вправе обратиться (см. §7.5, а также
`RequestsRepo.findById(id, projectId)`, возвращающий null вместо 403).

Админский чтение ломает этот инвариант осознанно. Если бы оно жило за тем же
хуком, каждый арендаторский роут исполнял бы код, **способный** выбрать чужой
проект, — в одном `if` от досягаемости. На соседнем скоупе хук не обходится,
а просто не зарегистрирован: `request.authContext` на этом пути не существует
вовсе.

Заголовок `X-Admin-Key`, а не `Authorization`, по той же логике: арендаторский
ключ и админский не должны быть взаимозаменяемы даже по ошибке.

Каждый принятый вызов логируется как `event: 'admin_read'` — это
единственный форензический след данного ключа (`api_keys.last_used_at` не
пишется ниоткуда, кроме собственного теста).

Роут монтируется, только если задан `ADMIN_API_KEY` (минимум 32 символа).
Не задан → 404, и это безопасное умолчание.

#### Стоимость — сумма двух колонок

`cost.total_usd = table_priced_usd + provider_reported_usd`.

| Слагаемое | Источник | Кто туда попадает |
|---|---|---|
| `table_priced_usd` | `request_events.cost_usd` — НАША цена по таблице `pricing` | Gemini chat: запрос синхронный, биллить постфактум нечего, двухставочная цена по токенам — единственная, что есть |
| `provider_reported_usd` | `request_billing.fal_cost_usd` — цена, названная САМИМ провайдером | fal (billing-events через крон) и Pika (инлайн в терминальном чтении задачи) |

Слагаемые **комплементарны**: запрос тарифицируется одним механизмом или
другим, но никогда обоими, — поэтому сумма даёт полный расход, а не двойной
счёт. Обе компоненты остаются в ответе раздельно, чтобы потребитель видел,
каким механизмом получена каждая часть.

**Считается двумя отдельными агрегатами и никогда не JOIN'ом.** Две
независимые причины, обе проверены в коде:

1. Строки событий **не уникальны** по `fal_request_id`.
   `QueueService.emitEmptyResultEvent` пишет ВТОРУЮ строку для уже
   завершённого запроса (тот же id, `endpoint: '/v1/queue/result'`,
   `cost_usd: null`), чтобы «оплачено за ничего» было видно. `LEFT JOIN`
   размножается по этим строкам и считает списание дважды.
2. Chat пишет `falRequestId: ''`, то есть любой join по этой колонке
   склеил бы все чатовые запросы окна в одну группу.

`request_billing` читается с `FINAL`: движок `ReplacingMergeTree`, и до
слияния кусков пересинхронизированный запрос существует в двух версиях —
обычная сумма посчитала бы его дважды.

#### Окна у слагаемых разные, и это указано в ответе

События фильтруются по `ts` (когда МЫ увидели терминальный статус), списания
— по `billed_ts` (когда провайдер зафиксировал списание). Это близкие, но не
совпадающие моменты: billing-sync идёт с лагом ~5 минут, у fal расчёт может
занять часы. Запрос, сделанный в 23:59, способен получить `billed_ts` уже
следующим днём. Альтернатива — свести списание к `ts` его события — требует
ровно того JOIN'а, которого мы избегаем. Поэтому расхождение не прячется, а
объявляется в блоке `window`.

#### Осиротевшие данные

`project_id`, присутствующий в ClickHouse, но отсутствующий в Postgres
(строку `projects` удалили, а история осталась — ClickHouse хранит её
независимо), попадает в отдельное поле `orphaned`, а не в `totals`.

Так `totals` остаётся ровно суммой `projects[]` — арифметику можно
проверить. Но и молча потерять эти деньги нельзя: при сверке с реестром
провайдера возник бы необъяснимый зазор. Поле появляется только при
наличии таких строк; каждая пишется в лог как `event:
'usage_orphan_project'`.

#### Чего в выгрузке нет

Поле `coverage.excludes` перечисляет это в каждом ответе, чтобы потребитель
не прочитал отсутствие как ноль: 401 (отказ авторизации), 429 (рейт-лимит) и
400 (тело отклонено до диспетчеризации) отсекаются плагинами, у которых нет
доступа к stats-буферу, и существуют только в логах. `error_message` всегда
пуст по решению §6.3.

#### Без кеша

`/v1/stats/me` кеширует по ключу `stats:<project>:<period>`, потому что
пространство ключей — три значения на проект. Произвольный диапазон с
точностью до миллисекунды делает его безграничным: запись в Redis на каждый
вызов при гарантированных 0% попаданий — строго хуже, чем без кеша.

---

## 7. Аутентификация и авторизация

Два механизма по префиксу токена.

### 7.1 Firebase JWT (мобильные клиенты)

#### Flow

1. Получаем `Authorization: Bearer <token>`.
2. Если **не** начинается с `agw_` → JWT.
3. `sha256(token)` → ищем в Redis `jwt:{hash}`.
4. Hit — используем результат.
5. Miss:
   - Парсим header, берём `kid`.
   - Получаем нужный ключ из `jose.createRemoteJWKSet` (in-memory кэш, см. ниже).
   - **Верифицируем подпись RS256** через `jose.jwtVerify`. Обязательно.
   - Проверяем claims:
     - `exp` > now
     - `iat` < now + 5s
     - `iss` = `https://securetoken.google.com/{aud}`
     - `aud` непустой
     - `sub` непустой
   - `SELECT * FROM projects WHERE firebase_aud = $1 AND status = 'active'`.
   - Нет — `403`.
   - Кэшируем результат в Redis с TTL = (`exp` - now).
6. Прикрепляем `AuthenticatedContext { project, source: 'jwt', user_id: token.sub }`.

JWKS endpoint: `https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com` (JWK-формат, который ожидает `jose.createRemoteJWKSet`). **НЕ** `/robot/v1/metadata/x509/...` — тот возвращает x509-сертификаты другой формы и даёт `JWKSInvalid` на каждой проверке (Stage 2 баг; anti-regression комментарий зафиксирован в `jwt-service.ts`).
Кэш JWKS — **только in-memory** внутри `jose.createRemoteJWKSet` (один инстанс на процесс, TTL по `Cache-Control` ответа Google). В Redis JWKS **не кладём** — это публичные ключи, расходы на распределённый кэш не оправданы, а инвалидация по `kid` уже встроена в jose.

Redis для JWT используется ровно одной строкой кэша: `jwt:{sha256(token)}` — это результат полной валидации (`AuthenticatedContext` или маркер "невалиден"), а не сами ключи.

### 7.2 API-ключи (бэкенды)

#### Формат

`agw_live_<32_chars>` для prod, `agw_test_<32_chars>` для тестовых.

При создании:
1. 32 случайных символа (base62) через `crypto.randomBytes`.
2. Полный ключ показываем **один раз**.
3. В БД: `sha256(full_key)`, prefix, label.

#### Flow валидации

1. Если префикс `agw_live_` или `agw_test_`:
2. `sha256(token)` → Redis `apikey:{hash}`.
3. Hit — результат.
4. Miss:
   ```sql
   SELECT k.*, p.*
   FROM api_keys k
   JOIN projects p ON k.project_id = p.id
   WHERE k.key_hash = $1
     AND k.revoked_at IS NULL
     AND p.status = 'active';
   ```
   - Нет — `401`.
   - Кэшируем 60s.
5. Асинхронно обновляем `last_used_at` (через очередь). **MVP-статус**: `ApiKeyService.markUsed` существует, но ещё не вызывается из hot-path, поэтому `last_used_at` пока НЕ заполняется (TODO: async-обновление вне hot-path — `markUsed` синхронный, см. TODO.md).
6. Прикрепляем `AuthenticatedContext { project, source: 'api_key', key_id }`.

### 7.3 Управление API-ключами

На MVP — через CLI скрипт:

```bash
pnpm tsx scripts/create-api-key.ts \
  --project-id <uuid> \
  --label "cleaner-pro-backend-prod"
```

Скрипт генерит ключ, считает хэш, делает INSERT, выводит полный ключ один раз.

Отзыв ключа — SQL:
```sql
UPDATE api_keys SET revoked_at = NOW() WHERE id = $1;
```

### 7.4 Rate limiting

Sliding window 60 секунд через Redis Sorted Set, **атомарно** одним Lua-скриптом.

- **Default**: `DEFAULT_RPM = 60` per project. Configurable via `RateLimitService({ defaultRpm })` constructor option (Stage 12 может прокинуть env-override без перекомпиляции).
- **Override** через `projects.rate_limit_rpm` (nullable INTEGER). NULL → используем `DEFAULT_RPM`. "Unlimited" не поддерживаем на MVP — см. TODO #26.
- **Scope**: лимит **общий** для проекта (JWT и API-key суммируются). Key shape: `ratelimit:{project_id}`.
- **Coverage**: считаем ВСЕ requests к `/v1/*` — submit, status, result, upload. Защита и от submission-DDoS, и от polling-DDoS.
- **На превышение**: `429 RATE_LIMIT` + `Retry-After: <sec>` header. Body — стандартный envelope `{error: {code, message}}`.

#### Lua-скрипт (атомарный)

Все 4 операции в одной EVAL, чтобы race между concurrent requests был невозможен:

```lua
-- KEYS[1] = ratelimit:{project_id}
-- ARGV[1] = now_ms
-- ARGV[2] = window_ms (60000)
-- ARGV[3] = limit (rate_limit_rpm)
-- ARGV[4] = unique suffix (crypto.randomBytes(4).toString('hex'))
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local cutoff = now - window

redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
local count = redis.call('ZCARD', key)
if count >= limit then
  local earliest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  return { 0, (tonumber(earliest[2]) + window) - now }   -- {blocked, retry_ms}
end
redis.call('ZADD', key, now, now .. ':' .. ARGV[4])
redis.call('PEXPIRE', key, window)
return { 1, 0 }   -- {allowed, 0}
```

- ZSET member = `<timestamp>:<rand4hex>`. Random suffix защищает от collision когда несколько requests прилетают в одну миллисекунду (ZADD требует unique members; same-score OK).
- `PEXPIRE` после каждого ZADD — Redis-side GC старых ключей, защита от unbounded growth для проектов которые перестали слать requests.
- Retry-After рассчитан как `ceil((earliest_ts + window - now) / 1000)` — секунды до освобождения самого старого слота.

#### Registration order

Fastify plugin chain в `/v1/*` scope:

```
authPlugin (onRequest)
  → rateLimitPlugin (onRequest, depends: ['auth'])
    → route handlers (Zod body parsing happens HERE, after rate-limit)
```

`rate-limit` ДОЛЖЕН быть после `auth` — нужен `request.authContext.project.id` для key. ДОЛЖЕН быть ДО Zod body validation — чтобы malformed bodies тоже считались (DoS защита). Pinned регрешн-тестом в C4.

#### Observability

- **Counter** `gateway_rate_limit_blocked_total{auth_source}` — эмитится из плагина (request-scoped, знает auth_source). НЕТ `project_id` label (cardinality discipline).
- **Log payload** (структурный, warn-level): `{event: 'rate_limit_blocked', projectId, authSource, limitRpm, retryAfterSec}` — эмитится из service (бизнес-логика, знает projectId). Двойная observability разделяет cardinality-safe metric от operator-readable trace.

### 7.5 Область применения

Auth-плагин регистрируется через Fastify `app.register(authPlugin, { prefix: '/v1' })`. Покрытие:

| Маршрут | Auth |
|---|---|
| `GET /health` | публичный |
| `GET /health/ready` | публичный |
| `*/v1/*` | обязателен `Authorization: Bearer <token>` |
| `GET /metrics` (Prometheus, появится в §11) | публичный, защищён сетевым уровнем (bind на loopback / приватная сеть) |

Маршрутизация JWT vs API-key — по префиксу токена: `agw_live_` или `agw_test_` → `ApiKeyService`, иначе → `JwtService`. Префиксная маршрутизация **в плагине**, не в роутах — роуты не знают, как клиент аутентифицирован, кроме `request.authContext.source`.

---

## 8. Pricing и биллинг

### 8.1 Сопровождение прайс-листа — manual CSV workflow

**Stage 9 C4 discovery: fal does NOT publicly expose a structured
pricing API.** Comprehensive probing across `api.fal.ai`,
`rest.alpha.fal.ai`, `api.alpha.fal.ai`, `queue.fal.run`, and
`fal.ai/api` with both `Key` and `Bearer` auth schemes returned
404 for every plausible pricing path. The only relevant endpoint
(`fal.ai/api/models`) exposes pricing as a **free-text markdown
string** (`pricingInfoOverride: "Your request will cost **$0.08**
per image..."`) — not machine-parseable without a brittle
string-scraper that would violate CLAUDE.md §10 ("никаких тихих
фолбэков"). See `docs/fal-api-notes.md` for the full discovery
record and re-test conditions.

**MVP scope therefore ships manual-pricing maintenance** rather
than the originally-planned automated cron sync. The pieces that
made it to production:

- `pricing` table with side-channel PK `(provider, model, unit,
  source)` — manual rows coexist with auto rows (Stage 9 C3).
- `PricingRepo.upsertAutoRow(...)`, `findBySource(...)`,
  `lastSyncAt()` — used by the CSV import job below.
- `SyncFalPricingFromCsvJob` (Stage 9 C5) — operator-triggered
  CSV import, NOT scheduled.
- `docs/operator-runbook.md` (Stage 9 C6) — monthly cadence
  steps, SQL examples for manual overrides, drift troubleshooting.

#### Operator workflow (monthly cadence)

Detailed steps in `docs/operator-runbook.md`. Summary:

1. Operator downloads the fal invoice / pricing schedule from the
   fal dashboard (no API; manual download).
2. Operator converts to CSV with columns: `provider, model, unit,
   unit_price_usd`. Tool: spreadsheet → CSV export, or hand-write
   small files for ad-hoc changes.
3. Operator runs `pnpm sync:pricing-from-csv <path-to-csv>`. CLI
   invokes `SyncFalPricingFromCsvJob.run(csvPath)`:
   - Parse + Zod-validate every row.
   - Upsert each via `pricingRepo.upsertAutoRow` (manual rows are
     never touched — decision I from D1 still holds).
   - Print per-row outcome (inserted / unchanged / updated /
     row-rejected) to stdout. Single JSON summary at the end for
     CI / scripting.
4. Operator inspects the summary, verifies expected row count.

There is NO automated cron sync. The cron primitive
(`Scheduler.scheduleCron`, Stage 9 C1) ships and is documented
as "reserved for future daily jobs once an automation source
appears" — see the C1 JSDoc.

#### CSV format

Required columns (in any order): `provider`, `model`, `unit`,
`unit_price_usd`. Header row mandatory. UTF-8 encoding;
BOM-prefix tolerated.

```csv
provider,model,unit,unit_price_usd
fal,fal-ai/flux/dev,image,0.025
fal,fal-ai/flux/schnell,image,0.003
fal,fal-ai/flux/pro,image,0.05
fal,fal-ai/whisper,second,0.0001
fal,fal-ai/flux/dev,megapixel,0.05
fal,fal-ai/sd-3.5-large,image,0.065
```

Notes on the sample above:
- `fal-ai/flux/dev` appears twice with DIFFERENT `unit` values
  (`image` + `megapixel`). Same model can be billed differently
  per output type — both rows coexist as `(provider='fal',
  model='fal-ai/flux/dev', unit=X, source='auto')` distinct
  rows in the pricing table.
- `unit_price_usd` is Decimal-parseable, ≤ 8 decimal places
  (matches `numeric(12,8)` schema precision — see §8.3).
  Token prices like `0.00000125` would be valid; raw float
  literals are NOT — operators write strings.
- Operator workflow + troubleshooting in
  `docs/operator-runbook.md` (lands in Stage 9 C6). The CLI
  prints per-row outcome to stdout + JSON summary at end —
  exact format pinned in C6 runbook examples.

Strict Zod validation:
- `provider` ∈ `{'fal'}` (single-provider literal for MVP; the
  Replicate provider arrives post-MVP).
- `model` non-empty string.
- `unit` ∈ `{'image', 'megapixel', 'second', 'token'}` (matches
  the pricing schema enum).
- `unit_price_usd` Decimal-parseable string (Decimal.js validates),
  positive, ≤ 8 decimal places (matches NUMERIC(12,8) precision).
- Unknown columns → reject row with diagnostic (operator
  typo'd a header, e.g. `price_usd` instead of `unit_price_usd`).
- Duplicate `(provider, model, unit)` rows in the same CSV →
  reject (ambiguous intent; operator must dedupe before re-running).
- Empty CSV (only header) → exit 0 with `outcome: 'nothing_to_do'`
  (no error — operator might be exploring).

#### Side-channel PK (decision A — unchanged)

`pricing` has `UNIQUE (provider, model, unit, source)`. Manual
and auto rows coexist for the same `(provider, model, unit)`
tuple. `PricingService.getPrice` query:

```sql
SELECT unit_price_usd, source FROM pricing
WHERE provider = $1 AND model = $2 AND unit = $3
  AND effective_from <= now()
ORDER BY source DESC, effective_from DESC
LIMIT 1;
```

Manual rows always win (`'manual' > 'auto'` lexicographically;
see `pricing.ts` source-enum JSDoc + TODO #39 on the
lexicographic-dependency trap). Manual rows are added via direct
SQL by the operator — `docs/operator-runbook.md` has the INSERT
template.

#### `lastSyncAt` invariant — now informational only

`pricingRepo.lastSyncAt()` still works but loses its load-bearing
role (originally drove F1 startup catchup, which is removed since
there's no automated sync). It's now an audit-only value:
`MAX(effective_from) WHERE source='auto'` tells operators when
the last CSV import landed. Useful in the runbook for
"когда последний раз мы обновляли прайс."

The success-only update invariant still holds — `upsertAutoRow`
only touches `effective_from` on successful UPSERTs, never on
failed CSV imports.

### 8.2 (reserved)

Section renumbered after Stage 9 C4 scope pivot. The
startup-catchup + cron-trigger content (D1 §8.2) no longer
applies — there's no auto sync to catch up to and no cron
schedule to manually trigger. The CLI script `pnpm
sync:pricing-from-csv` (§8.1) is the only manual trigger.

If a future Stage adds an automated source (fal exposes an API,
or we adopt third-party pricing aggregator), this section
returns to documenting the startup-catchup behavior at that
time.

### 8.3 Расчёт стоимости

`PricingService.getPrice(provider, model)` ищет активную запись в `pricing` (последняя по `effective_from <= now()`) с positive cache (`pricing:*` TTL 5 мин) и negative cache (`pricing:unpriced:*` TTL 1 мин). На transition unpriced → priced (модель появилась в `pricing` после ранее закэшированного `null`) negative ключ удаляется в момент SET'а positive.

`PricingService.calculateCost(price, usage)` возвращает union-тип:

```ts
const PriceUnit = z.enum(['image', 'megapixel', 'second', 'token']);

type CostCalculation =
  | { costUsd: string; isUnpriced: false; errorReason: null }
  | { costUsd: null;   isUnpriced: true;  errorReason: 'no_price' | `missing_metric:${PriceUnit}` };
```

Всё через **Decimal.js** (никаких `number`/float). Multiplication по `unit`:
- `image` × `usage.numImagesOutput`
- `megapixel` × `usage.megapixels` (Decimal string)
- `second` × `usage.seconds` (Decimal string)
- `token` × `usage.tokens`

Отсутствие соответствующей метрики в `usage` → `errorReason: 'missing_metric:<unit>'`, `costUsd: null`, событие пишется с `is_unpriced=1`. Отсутствие price → `errorReason: 'no_price'`, метрика `pricing_unpriced_total{provider}` инкрементится в `getPrice` (не в `calculateCost`).

### 8.4 Сверка биллинга — manual entry + ClickHouse self-consistency

**Stage 9 C4 scope pivot:** the originally-planned automated
`reconcile-fal-usage` job depended on fal's Usage API, which
doesn't exist publicly (see §8.1 discovery note). MVP ships
operator-triggered reconciliation instead — operator downloads
the fal invoice from the dashboard, enters the daily total via
CLI, the job aggregates our own ClickHouse data and computes drift.

#### Operator workflow

Monthly or per-incident, NOT daily:

1. Operator downloads the fal invoice for a specific period
   (UTC-calendar day) from the fal dashboard.
2. Operator runs the CLI:
   `pnpm reconcile:enter-manual <period-date> <fal-billed-usd>`
   - `period-date` ∈ `YYYY-MM-DD` (UTC; decision G unchanged).
   - `fal-billed-usd` Decimal-parseable string.
3. `ReconcileFromManualEntryJob.run({ periodDate, falBilledUsd })`:
   - Aggregates gateway-side: `SELECT sum(cost_usd) FROM
     request_events WHERE ts >= startDate AND ts < endDate`
     (ClickHouse, Decimal arithmetic).
   - Classifies drift via 3-level threshold (unchanged from D1).
   - Persists row via `billingReconciliationRepo.upsertByPeriod`
     (idempotent — re-running the same `period-date` with a
     corrected `fal-billed-usd` overwrites in place per the
     Stage 9 C2 ON CONFLICT DO UPDATE design).
   - Emits structured log alerts per drift level (Sentry pickup
     in Stage 11).
4. Operator inspects the printed summary; investigates if drift
   is moderate / significant.

#### Reconciliation window (decision G — unchanged)

**Strict UTC calendar day**: `[YYYY-MM-DDT00:00:00.000Z,
YYYY-MM-DDT23:59:59.999Z]`. Operator passes the date as
`YYYY-MM-DD`; the job computes the boundaries.

One row per `period_date` in `billing_reconciliation`
(UNIQUE constraint). Re-running with a corrected value is
idempotent — same `period_date` triggers `ON CONFLICT DO UPDATE`.

#### Drift detection — 3 уровня (unchanged from D1)

| % range | Уровень | Действие | Лог event |
|---|---|---|---|
| `< 1%` | silent | persist row, no alert | (debug only) |
| `1–5%` | moderate | persist + warn-лог | `reconcile_drift_moderate` |
| `> 5%` | significant | persist + error-лог (Stage 11 → Sentry alert) | `reconcile_drift_significant` |

Tunable: `USAGE_RECONCILE_WARN_PERCENT=1`, `USAGE_RECONCILE_ERROR_PERCENT=5`.

`drift_percent = (fal_billed - gateway_recorded) / fal_billed × 100`
(Decimal). Special case `fal_billed = 0` and `gateway_recorded > 0`:
`drift_percent = NULL`, `drift_level = 'significant'`, log
`event: 'reconcile_unexpected_gateway_charges'`. Special case
`fal_billed = 0` and `gateway_recorded = 0`: drift = 0, level =
silent (no charges either side; runbook recommends investigating
whether the period had any activity at all).

#### `details` JSONB shape for manual entries

Every manual-reconcile row carries an audit-trail payload in
`billing_reconciliation.details` so a future investigation
("why was drift > 5% for May 18?") can identify who entered the
value and via which tool. Fixed shape for the manual CLI path:

```json
{
  "source": "manual_cli",
  "entered_at": "2026-05-19T08:30:42.123Z",
  "cli_version": "1.0.0",
  "operator_note": "optional free text from --note flag"
}
```

Field rationale:
- `source: 'manual_cli'` — distinguishes from future automated
  source (`source: 'fal_usage_api'` when TODO #40 triggers).
  Bounded enum; new sources add explicit Zod entries to
  `BillingReconciliationDetailsSchema`.
- `entered_at` — wall-clock ISO-8601 UTC. Distinct from the
  row's `created_at` (DB-side timestamp on first INSERT, may
  differ if the CLI buffered before DB write) AND from
  `period_date` (the UTC day being reconciled). Three
  timestamps each answer a different question.
- `cli_version` — semver from `packages/scripts/package.json`
  at the time the CLI ran. Critical when investigating
  "did this row use the old drift formula or the new one?"
  after a CLI change. Bump the version in package.json
  whenever the persisted shape changes.
- `operator_note` — optional `--note "..."` flag on the CLI.
  Free-form; operator writes context like "re-entered after
  fal support ticket #1234". `.passthrough()` schema (see
  C2 details JSONB JSDoc) means other ad-hoc fields are
  preserved too.

If `source` is missing on read (legacy rows or hand-edited
JSONB), Zod's `.passthrough()` shape returns whatever's there;
downstream readers should default-treat missing `source` as
`'manual_cli'` for backward-compat. Pin this with a unit test
in C7.

#### What got cut: orphan detection (decision H from D1)

Orphan detection cross-referenced fal's per-request billing IDs
against `requests.external_id`. **Without the fal Usage API there
is no list of fal-billed IDs to compare against.** Closure path
for TODO #15 (N≥30 days of zero orphans) is no longer reachable
through this job. TODO #15 stays at "partial closure" status — the
Stage 8 ancient-row timeout sweeper still catches orphans-with-
DB-rows; the orphans-without-DB-rows class stays open until fal
exposes a per-request listing API.

Tracked in the new TODO #40 ("fal Pricing/Usage API когда
появится") with the trigger condition "fal announces a
programmatic billing API → revisit Stage 9 with the original
D1 auto-sync design."

> **UPDATE 2026-06:** TODO #40 partially triggered — fal shipped a
> **billing-events** API that DOES return a per-request fal-billed
> list. The per-request exact-cost half is now built (§8.6,
> `billing-sync` job). Orphan detection (#15) and auto-derived daily
> reconciliation from those sums remain Phase 2 — the manual CLI above
> stays the source of the `billing_reconciliation` aggregate for now.

### 8.5 Для клиентов

В `/v1/stats/me` — наша подсчитанная стоимость. На UI: "оценочная, точная по итогам месяца от fal.ai".

### 8.6 Точная стоимость per-request — billing-sync (2026-06)

fal's **billing-events** API (`GET api.fal.ai/v1/models/billing-events`,
admin-key scoped) returns fal's **exact per-request cost**. This is the
*usage* half of the original D1 auto-sync design, unblocked after the
Stage 9 C4 "no usage API" finding (see `docs/fal-api-notes.md` "UPDATE
2026-06"). It is distinct from the `request_events.cost_usd` **estimate**
the gateway stamps from our `pricing` table — billing-sync records fal's
own number, the ground truth for per-project spend.

**`FalAccountProvider`** (`core/providers/fal/`) — read-only client for
`api.fal.ai`, separate from `FalQueueProvider` (`queue.fal.run`). GET is
idempotent → retried on 5xx/network (same backoff harness). Converts
`cost_estimate_nano_usd / 1e9` → USD via `Decimal` (no float rounding),
follows cursor pagination, maps fal errors to `ProviderError` subclasses.
Auth via `FAL_ADMIN_API_KEY` (admin scope, NOT the queue `FAL_API_KEY`).

**`billing-sync` job** (`core/jobs/`, scheduled in `worker/` every ~5
min, **opt-in** — only when `FAL_ADMIN_API_KEY` is set). Each tick:

1. Abandon terminal requests still unbilled past 24 h (stop re-checking
   forever) — non-fatal.
2. Find ≤50 terminal requests with a fal `external_id`, not yet
   billing-resolved, completed > 5 min ago (lag buffer — give fal time
   to bill).
3. Query billing-events for those ids within a covering window
   (`start`+`end` are mandatory — an id-only query returns nothing).
4. Sum fal's cost per `request_id` (a request may have >1 line item),
   map to our project via `external_id`, INSERT into ClickHouse
   `request_billing`.
5. Mark `requests.billed_synced_at = now()`. Requests fal hasn't billed
   yet stay pending → retried next tick. Completeness comes from the
   pending→retry loop, not the fixed lag.

**Idempotency:** `request_billing` is `ReplacingMergeTree(synced_at)`
keyed by `request_id`; a crash between the CH write and the Postgres
mark re-syncs without double-counting. Storage: Postgres migration
`0005` (`requests.billed_synced_at` + a partial index on pending
terminal rows); ClickHouse migration `0001_request_billing`.

**Surfaced** in the Grafana "Projects — usage & spend" dashboard as the
`actual_spend_usd` column + an actual-spend-over-time panel, alongside
the estimate.

**Phase 2 (not yet built):** derive the daily `billing_reconciliation`
aggregate from `request_billing` sums (replacing the manual CLI for the
common case) and close the #15 orphan-detection path via a window-sweep
over billing-events. The manual reconcile CLI (§8.4) stays as the
authoritative aggregate until then.

---

## 9. Загрузка изображений

Используем fal storage. Своего хранилища нет. Детальные observed shapes в `docs/fal-api-notes.md` (storage section, verified 2026-05-18).

### 9.1 Flow

Клиент шлёт изображение на `POST /v1/images/upload`. Наш прокси делает два HTTP-запроса к fal:

**Шаг 1 — получаем токен загрузки** (кэшируется в Redis, §9.4):

```http
POST https://rest.alpha.fal.ai/storage/auth/token?storage_type=fal-cdn-v3
Authorization: Key <FAL_API_KEY>
Content-Type: application/json

{}

→ HTTP 200
  {
    "token": "eyJ...",
    "created_at": "...",
    "expires_at": "...",
    "token_type": "Bearer",
    "base_url": "https://v3b.fal.media"
  }
```

`token_type: "Bearer"` — **не** `Key`. На шаге 2 префикс другой, чем на queue API.

**Шаг 2 — загружаем файл:**

```http
POST {base_url}/files/upload
Authorization: Bearer {token}
Content-Type: image/png
Body: <raw bytes>

→ HTTP 200
  {
    "access_url": "https://v3b.fal.media/files/b/.../filename.png",
    "uploaded": true
  }
```

**Raw bytes, NOT multipart/form-data**. Это контр-интуитивно (fal documentation usually wraps in `-F`), но проверено live на 2026-05-18. Аплоадя multipart, fal сохраняет ВЕСЬ envelope (boundaries + headers + bytes) как один blob с `Content-Type: multipart/form-data` и `.bin` extension. С raw bytes — fal сохраняет тоже, что прислали, с правильным Content-Type и extension в URL (`.png`/`.jpg`/`.webp`).

Возвращаем клиенту `access_url` под ключом `url`. Клиент использует его в `input` последующих submit-запросов. fal CDN сервит файл публично (no auth), Content-Type preserved.

### 9.2 Валидация на нашей стороне

Перед загрузкой в fal проверяем:

- **Multipart структура** через `@fastify/multipart` strict limits:
  `{fileSize: 20 MB, files: 1, fields: 0, parts: 1}`. Любое нарушение → 400 `VALIDATION` с reason в `cause` для логов.
- **MIME по сигнатуре** через `file-type` библиотеку (NPM `file-type`). Никогда не доверяем клиентскому `Content-Type` заголовку — атакующий пишет туда что угодно. Allowlist: `image/jpeg`, `image/png`, `image/webp`. Файл вне allowlist → 400 `VALIDATION` с `cause.reason = 'mime_not_allowed'`.
- **Без resize/conversion** — клиент сам отвечает за валидность изображения для целевой модели.

### 9.3 TTL файлов в fal

По умолчанию fal CDN хранит файлы минимум 7 дней. Можно управлять через заголовок `X-Fal-Object-Lifecycle-Preference` per request — на MVP не используем.

### 9.4 Кэш токена загрузки

Токен из §9.1 шага 1 кэшируется в Redis ключом `fal:storage:token`. Кэш хранит составную структуру **атомарно** (всё или ничего, никогда `base_url` без `token`):

```ts
interface CachedStorageToken {
  readonly token: string;
  readonly tokenType: 'Bearer';
  readonly baseUrl: string;
  readonly expiresAt: string; // ISO от fal
}
```

Redis TTL: `min(expires_at - now - 5min, 24h)`. Cap 24 часами защищает от непредсказуемого изменения TTL в fal API (наблюдалось 30 дней — кэшировать так долго рискованно, плюс невозможна форс-ротация при компрометации).

Один токен на gateway-процесс. НЕ per-project: токен минтится из `FAL_API_KEY` (env default), не из `projects.fal_api_key` override. Stage 6 принимает это упрощение; per-project storage tokens — отдельная дискуссия когда появится override.

Cache-miss path: вызов fal storage/auth/token, сохранение в Redis с computed TTL, использование.

### 9.5 Безопасность

- API-ключ fal остаётся на нашем прокси, не светится клиенту.
- Никакого resize/conversion — клиент сам отвечает за корректность.
- MIME-валидация ПОСЛЕ загрузки байтов в наш буфер, ДО форвардинга в fal. Защита от MITM-атак, где клиент шлёт `Content-Type: image/png` поверх `.exe` payload.

### 9.6 На будущее — мультипровайдер

Когда добавим Replicate, нужно решить, как загружать файлы для него:
- Replicate тоже принимает base64 data URI и публичные URL.
- Можно использовать наш fal-URL как универсальный (Replicate его скачает).
- Либо реализовать стратегию загрузки per provider.

Решение принимаем в момент добавления Replicate.

---

## 10. Очереди

Используем queue API fal.ai. Своей не строим.

### 10.1 Lifecycle

```
queued (POST /submit) → in_progress → completed (terminal)
                                    → failed
                                    → timeout (выставляется воркером)
```

**Маппинг fal → наш status**:

| fal status (наблюдаемые) | наш `requests.status` |
|---|---|
| `IN_QUEUE` | `queued` |
| `IN_PROGRESS` | `in_progress` |
| `COMPLETED` | `completed` |
| `FAILED` | `failed` |
| (нет ответа > 1ч) | `timeout` (воркер `poll-stale-jobs`) |

Спецзначения `NOT_FOUND` (HTTP 404), `ALREADY_COMPLETED` (HTTP 400 cancel) — это ошибки уровня запроса, не статусы; маппятся в `NotFoundError` и в специфические возвраты `cancel`.

### 10.2 Polling клиентом

Клиент опрашивает `/v1/queue/status/:request_id`. Рекомендованный backoff: 2s, 4s, 8s, 16s, далее каждые 30s.

### 10.3 Provider abstraction

Сервисы не зависят от fal HTTP API напрямую. Они принимают `QueueProvider` через конструктор:

```ts
export interface QueueProvider {
  submit(input: QueueSubmitInput): Promise<QueueSubmitResult>;
  pollStatus(input: QueuePollStatusInput): Promise<QueueStatusResult>;
  fetchResult(input: QueueFetchResultInput): Promise<QueueFetchResultOutput>;
}
```

Stage 4 предоставляет `FalQueueProvider`. При добавлении Replicate (вне MVP) появится `ReplicateQueueProvider` с тем же интерфейсом — потребители не меняются.

**Per-call API key**: метод принимает `apiKey` параметром, не хранит в конструкторе. Один провайдер обслуживает все проекты:

```ts
provider.submit({ apiKey: project.falApiKey ?? DEFAULT_FAL_API_KEY, model, input })
```

**Маппинг ошибок fal → AppError** (см. `shared/errors/app-error.ts`):

| fal HTTP | shared/errors класс | statusCode (наш) | code |
|---|---|---|---|
| 401 / 403 | `ProviderAuthError` | 500 | `PROVIDER_AUTH_FAILED` |
| 404 (`NOT_FOUND`) | `NotFoundError` | 404 | `NOT_FOUND` |
| 422 (validation) | `ValidationError` | 400 | `VALIDATION` |
| 5xx | `ProviderUnavailableError` | 502 | `PROVIDER_UNAVAILABLE` |
| network / timeout | `TimeoutError` | 504 | `TIMEOUT` |
| Zod schema mismatch | `ProviderError` | 502 | `PROVIDER_ERROR` |

401/403 от fal — это **наша вина** (наш ключ плохой), отсюда `statusCode=500` у `ProviderAuthError`. Клиент видит 500, оператор видит `PROVIDER_AUTH_FAILED` в логах и идёт чинить ключ.

**Retry policy** (CLAUDE.md §10.4): non-idempotent `submit` — без retry. Idempotent `pollStatus` / `fetchResult` — full jitter exp backoff, 3 attempts, base 250ms, max 5000ms, retry только на 5xx + ECONNREFUSED/ETIMEDOUT/ECONNRESET. Внешний `AbortSignal` (из request scope или shutdown) обрывает retry loop.

**URL trust boundary**: `pollStatus.statusUrl` и `fetchResult.responseUrl` валидируются через `new URL(...).origin === new URL(baseUrl).origin` перед использованием. Защита от spoofed URL (см. `docs/fal-api-notes.md`).

### 10.4 Воркер `poll-stale-jobs`

Раз в **300s (5 минут)** — interval в `worker/config.ts` (`WORKER_POLL_STALE_INTERVAL_MS`). Safety-net для request lifecycle; primary status path остаётся route'ом (Stage 5 sync-poll).

#### Row selection

```sql
SELECT *
FROM requests
WHERE status IN ('queued', 'in_progress')
  AND created_at < NOW() - INTERVAL '10 minutes'
  AND (last_polled_at IS NULL OR last_polled_at < NOW() - INTERVAL '5 minutes')
ORDER BY created_at ASC
LIMIT 50;
```

Triple filter: `status` (only stuck), `created_at` (not fresh — route handles those), `last_polled_at` (don't re-hit fal too soon). `ORDER BY created_at ASC` — process oldest first, gives priority to the worst-stale.

`LIMIT 50` per tick is the **hard cap**. Bumping it requires investigating root-cause first (см. TODO #28 + JSDoc invariant в job).

#### Per-row outcomes

| Condition | Action | Outcome label |
|---|---|---|
| `created_at < now - 1h` | Direct `UPDATE` to `status='timeout'`, **no fal poll** (saves an API call for a job that's already given up on) | `timeout` |
| fal returns terminal (completed/failed) | `updateStatusAndPolled` to terminal + `acquireMetricEmitLock` → emit `gateway_requests_total` + duration histogram if won. Race-safe: ONE of route/sweeper wins the lock, the other no-ops the metrics. | `terminated` |
| fal returns in-flight | Bump `last_polled_at` only | `polled` |
| fal error / network | Log + skip this row, continue iterating | `error` |

#### Job-level result

- All rows OK → `success`
- ≥1 row produced `error` outcome but others succeeded → `partial`
- Initial SELECT failed (DB down) → `fail`
- 0 rows matched → `skipped` with `reason: 'nothing_to_do'`

Per-row error in one row doesn't fail the whole job — one bad request shouldn't stop the sweeper from making progress on the 49 others.

### 10.5 Error envelope контракт

Все ошибки, идущие наружу через `gateway/plugins/error.ts`, имеют единый shape:

```json
{ "error": { "code": "VALIDATION", "message": "..." } }
```

**Никогда** в response body:
- `cause` (Error.cause из AppError) — может содержать stack trace / внутренние детали.
- `stack`.
- Произвольные поля из `err.cause` (включая body провайдера, request payload).

**Всегда** в `request.log`:
- AppError 5xx → `request.log.error({ err, cause: err.cause }, message)`.
- AppError 4xx → `request.log.warn({ err }, message)` (без cause — обычно валидационная диагностика, шум для алертов).
- Unknown error → `request.log.error({ err }, 'Unhandled error')` (генерим `INTERNAL_ERROR` envelope).

Это разделение обеспечивает Sentry pickup (через pino → Sentry transport на Stage 11) с полным контекстом без утечек наружу.

---

## 11. Логирование, метрики, мониторинг

### 11.1 Логи

- `pino`, JSON, info+ в prod.
- **Не логируем**: тело, JWT/API-ключ, секреты, контент файлов.
- **Логируем**: project_id, request_id, model, provider, status, latency, error, auth_source.

### 11.2 Метрики Prometheus

Сервисы не зависят от prom-client напрямую. Они принимают `MetricsRecorder` через конструктор:

```ts
export interface MetricsRecorder {
  inc(name: string, labels?: Record<string, string>): void;
}
```

Stage 3 предоставляет `noopMetricsRecorder` (truly no-op, для тестов) и `createPinoMetricsRecorder(logger)` (продакшен-дефолт, пишет `debug` события — даёт видимость без Prometheus). Stage 11 добавит `createPrometheusMetricsRecorder(registry)`; callers не меняются.

**Cardinality discipline**: `labels` keys и values — bounded enums. Разрешено: `reason`, `unit`, `provider`, `status`, `auth_source`. **Запрещено**: `project_id`, `request_id`, `model`, любые UUID/unbounded строки. Высокая cardinality убивает Prometheus TSDB.

Известные метрики (Stage 3 эмиттит первые 5, Stage 11 добавит остальные):

| Metric | Labels | Источник |
|---|---|---|
| `pricing_unpriced_total` | `provider` | PricingService |
| `stats_emit_failed_total` | `reason` ('redis_timeout', 'redis_error', 'buffer_overflow', 'serialization_error') | StatsBuffer |
| `worker_stats_repush_total` | — | ClickHouseStatsWriter |
| `worker_stats_data_loss_total` | — | ClickHouseStatsWriter |
| `stats_shutdown_flush_failed_total` | `reason` ('timeout') | Gateway onClose hook |
| `gateway_requests_submitted_total` | `provider`, `auth_source` | Stage 5 (S9) |
| `gateway_requests_total` | `provider`, `status` (terminal), `auth_source` | Stage 5 (S9) |
| `gateway_request_duration_seconds` | `provider`, `status` (histogram) | Stage 5 (S9) |
| `gateway_upload_total` | `provider`, `status` ('success'\|'fail'\|'rejected') | Stage 6 |
| `gateway_upload_bytes` | `provider` (histogram) | Stage 6 |
| `gateway_upload_duration_seconds` | `provider` (histogram) | Stage 6 |
| `gateway_rate_limit_blocked_total` | `auth_source` | Stage 7 |
| `gateway_auth_cache_hits_total` | `type` ('jwt'\|'api_key') | Stage 5+ |
| `gateway_provider_errors_total` | `provider` | Stage 5+ |
| `gateway_stats_requests_total` | `period` ('24h'\|'7d'\|'30d'), `auth_source` ('jwt'\|'api_key') | Stage 10 (/v1/stats/me) |
| `gateway_stats_cache_hits_total` | `period` ('24h'\|'7d'\|'30d') | Stage 10 (Redis cache effectiveness) |

**Single-emit guard для terminal-метрик** (`gateway_requests_total`, `gateway_request_duration_seconds`):

И `/v1/queue/status` route, и Stage 8 sweeper наблюдают transition в terminal status. Чтобы один и тот же request не учитывался дважды, обе точки emit'а закрыты single-writer pattern на колонке `requests.metric_emitted_at`:

```sql
UPDATE requests
SET metric_emitted_at = NOW()
WHERE id = $1 AND metric_emitted_at IS NULL
RETURNING id;
```

- Возвращена строка → мы выиграли race → эмитим counter+histogram.
- Пусто → другой writer уже emit'нул → пропускаем.

Запрос атомарен на уровне Postgres MVCC. Repo экспонирует это как `acquireMetricEmitLock(id): Promise<boolean>`.
| `worker_jobs_processed_total` | `job_name`, `status` ('success'\|'partial'\|'skipped'\|'fail') | Stage 8 |
| `worker_jobs_duration_seconds` | `job_name` (histogram) | Stage 8 |
| `worker_poll_stale_outcomes_total` | `outcome` ('polled'\|'terminated'\|'timeout'\|'error') | Stage 8 |
| `worker_pricing_sync_outcomes_total` | `outcome` ('inserted'\|'updated'\|'unchanged'\|'row_rejected') | Stage 9 (CSV import — see §8.1) |
| `worker_reconcile_drift_total` | `level` ('silent'\|'moderate'\|'significant') | Stage 9 (manual entry — see §8.4) |

**Stage 9 C4 scope pivot — metrics that did NOT ship:**

  - `worker_pricing_drift_total` — required automated price-change
    detection from a fal API; CSV import is operator-curated so
    drift classification doesn't apply (any change in the CSV is
    intentional). If a future automation source appears, this
    metric returns with the original `level` enum.
  - `worker_orphan_fal_requests_total` — required fal Usage API
    to enumerate fal-billed request_ids. Without it, orphan
    detection (TODO #15 closure path) is unreachable. The Stage 8
    ancient-row timeout sweeper still catches orphans-with-DB-
    rows; orphans-without-DB-rows stay TODO.

### 11.3 Sentry

**One project**, two services (`gateway` + `worker`), tagged so
operators filter triage queue by surface area.

Mandatory tags on every event:

  - `service` ∈ {`gateway`, `worker`} — which process emitted it.
  - `environment` ∈ {`dev`, `staging`, `prod`} — Stage 12 env, but
    the tag ships in Stage 11 so dev events stay separate during
    pre-prod testing.
  - `event_tag` — bounded category used for alert/group routing
    (see table below).

Transport: pino logger has a Sentry transport attached at
`error` level. The pino log shape (`err`, `cause`, contextual
fields like `project_id`/`request_id`) feeds Sentry context
without manual `Sentry.captureException` calls in business code.
A handful of explicit `Sentry.captureException` are reserved for
boundary paths where the error doesn't go through pino (e.g.
Fastify's `setErrorHandler` already-formatted 5xx responses).

#### Event-tag routing rules

`event_tag` is the discriminator. Per-event-tag decision table:

  | event_tag | Severity | Routing | Notes |
  |---|---|---|---|
  | `provider_error` | error | **page** (PagerDuty Stage 12) | fal returned non-2xx after retries. Customer-facing 502. |
  | `provider_timeout` | error | **page** | retry exhausted on a hung fal endpoint. Customer-facing 504. |
  | `auth_unexpected` | error | **page** | JWT/API-key verify threw something other than AuthError — likely a bug or Firebase outage. |
  | `migration_failure` | fatal | **page** | DB or CH migration crashed mid-run. Production data-loss adjacent. |
  | `shutdown_flush_failed` | error | **page** | stats buffer didn't drain within shutdown deadline. Data loss confirmed. |
  | `validation_error` | warn | **group** (no page) | client-side bad input. Group by route + error message; spikes raise an aggregate ticket. |
  | `rate_limit_block` | info | **throwaway** (sample 1/100) | high-volume, low-signal. Sampled in case of a forensics need. |
  | `cache_corruption` | warn | **group** | Redis cache returned non-parsing payload. Almost always a deploy issue. |
  | `pricing_drift_lookup_miss` | warn | **group** | request hit an unpriced model. Aggregate ticket per (provider, model) pair. |
  | `reconcile_drift_significant` | warn | **page** during operator hours, group off-hours | billing reconciliation >5% drift on a row. Operator must investigate next business day. |
  | `job_failed` | error | **group** | scheduler job `fail` outcome. Page if same job_name fails 3× in a row (alert rule, not Sentry). |
  | `unexpected` | fatal | **page** | catch-all for uncategorized errors. Tag is added at the Fastify error plugin / pino `error.uncaught` handler when no other tag applies. Should trend to zero — non-zero = missing tag definition. |

Implementation: an `eventTag` field on log calls is mapped by
the Sentry transport to `Sentry.setTag('event_tag', value)` on
the captured event. Calls that don't set it fall under
`unexpected` — that's a code smell to fix, not a runtime feature.

#### PII guards

- `user.id` not set (mobile JWT `sub` is a Firebase UID, not PII
  per our privacy contract, but excluded by default — operator
  opt-in via Stage 12 config if a debugging case arises).
- Request bodies NEVER attached. Pino's `request.body` is already
  excluded from logs (§11.1); the Sentry transport doesn't
  re-fetch it.
- Sentry's default `beforeSend` strips `Authorization`,
  `Cookie`, `api-key` headers — verify in C2 with a unit test
  that plants those in the captured event payload.

### 11.4 Grafana дашборды

**Provisioning**: file-based (`ops/grafana/dashboards/*.json`
+ `ops/grafana/provisioning/*.yaml`). Dashboards are in git;
manual edits in the Grafana UI are documentation-only (any
real change must go through a PR). Same convention as Prometheus
rule files (§11.5).

#### Dashboard inventory (5 boards)

**1. `gateway-overview.json`** — single-pane health for the
gateway service. Pinned panels in left-to-right top-to-bottom
order:

  - **Top row (single-stats)**: RPS (`sum(rate(gateway_requests_submitted_total[5m]))`),
    error rate % (`sum(rate(gateway_requests_total{status="failed"}[5m])) / sum(rate(gateway_requests_total[5m]))`),
    p95 latency (`histogram_quantile(0.95, sum by (le) (rate(gateway_request_duration_seconds_bucket[5m])))`).
  - **Submit-vs-complete divergence (in-flight)** — line:
    `sum(rate(gateway_requests_submitted_total[5m])) - sum by () (rate(gateway_requests_total[5m]))`.
    Useful for detecting stuck queues.
  - **Per-status terminal mix** — stacked area, broken down by
    `status` ∈ {completed, failed, timeout}.
  - **Auth-source mix** — pie: `sum by (auth_source) (rate(gateway_requests_submitted_total[5m]))`.
  - **Provider retries** — `sum by (operation) (rate(provider_retry_attempt_total[5m]))` +
    `sum by (operation) (rate(provider_retry_exhausted_total[5m]))` overlay.
  - **Rate-limit block rate** — `sum by (auth_source) (rate(gateway_rate_limit_blocked_total[5m]))`.
  - **Upload health** — stacked: `sum by (status) (rate(gateway_upload_total[5m]))`;
    p95 upload duration; upload byte size histogram heatmap.
  - **Process** — Node.js heap, event-loop lag, file descriptors
    (prom-client defaults).

**2. `worker-overview.json`** — single-pane health for the worker
service.

  - **Job tick rate** — `sum by (job_name) (rate(worker_jobs_processed_total[5m]))`.
  - **Job outcome mix** — stacked by `status` ∈ {success, partial,
    skipped, fail}.
  - **Job duration p50/p95** — `histogram_quantile(0.5, ...) by (job_name)`
    + `histogram_quantile(0.95, ...) by (job_name)`.
  - **Stats flush throughput** — `rate(worker_stats_written_total[5m])`,
    overlay `rate(worker_stats_parse_failed_total[5m])` (error
    line, should be flat at 0).
  - **Stats integrity** — `rate(worker_stats_repush_total[5m])`
    (re-push events) + `rate(worker_stats_data_loss_total[5m])`
    (data loss, RED alert if non-zero).
  - **Poll-stale outcomes** — `sum by (outcome) (rate(worker_poll_stale_outcomes_total[5m]))`.
  - **Process** — same Node.js defaults as gateway.

**3. `billing-pricing.json`** — operator-facing financial-ops
board.

  - **Unpriced model rate** — `sum by (provider) (rate(pricing_unpriced_total[5m]))`.
    Action: investigate when non-zero — pricing CSV is missing
    a row.
  - **Pricing cache corruption** — `rate(pricing_cache_corruption_total[5m])`.
  - **CSV import outcomes** — `sum by (outcome) (rate(worker_pricing_sync_outcomes_total[5m]))`
    (one-shot CLI events; rare in steady state).
  - **Reconciliation drift trend** — over 30d:
    `sum by (level) (worker_reconcile_drift_total)`. Shows the
    operator's monthly reconciliation pattern.
  - **Annotation row**: deploy markers + manual CLI invocations
    (operator-driven events). Stage 11 only auto-annotates deploy
    via `GIT_SHA` env; operator CLI annotations are a Stage 13
    polish.

**4. `stats-api.json`** — `/v1/stats/me` operations board (per
the C5 observability-recipes Stage 10 section).

  - **Request rate per period** — `sum by (period) (rate(gateway_stats_requests_total[5m]))`.
  - **Cache hit ratio** — `sum(rate(gateway_stats_cache_hits_total[5m])) / sum(rate(gateway_stats_requests_total[5m]))`.
  - **Auth-source mix** — `sum by (auth_source) (rate(gateway_stats_requests_total[5m]))`.
  - **Cache health** — `sum by (op) (rate(gateway_stats_cache_errors_total[5m]))`
    + `sum by (period) (rate(gateway_stats_cache_corruption_total[5m]))`.
  - **ClickHouse load (proxied via misses)** — `sum by (period) (rate(gateway_stats_cache_misses_total[5m]))`.
  - **Future panel placeholder** — p95 latency once
    `gateway_request_duration_seconds_bucket{route="/v1/stats/me"}`
    pivots from Stage 5 to per-route (C4 of Stage 11 adds
    per-route labels to the histogram).

**5. `provider-fal.json`** — fal-specific health.

  - **Retry attempt rate per operation** — `sum by (operation) (rate(provider_retry_attempt_total[5m]))`.
  - **Retry exhausted rate per operation** — same metric `_exhausted_total`.
  - **Storage cache corruption** — `rate(storage_cache_corruption_total[5m]) by (reason)`.
  - **Per-operation p95 (when histogram lands)** — placeholder for
    Stage 13's `provider_operation_duration_seconds_bucket{operation}`.

#### Optional later (Stage 11 stretch — not in primary scope)

  - `rate-limit-detail.json` — per-`auth_source` blocked rate
    + Retry-After distribution (needs a Stage 12 histogram).
  - `queue-detail.json` — per-`status` flow with submit→
    in_progress→completed conversion funnel.

These are stretch only because the primary 5 already cover the
on-call needs; we add them when pilot operators ask for the slice.

### 11.5 Алерты

**Provisioning**: file-based Prometheus rules
(`ops/prometheus/rules/*.yaml`) + Alertmanager routes
(`ops/alertmanager/*.yaml`). Same git convention as dashboards.
Production routes go to PagerDuty (high-severity) +
email/Slack (warning); dev environment routes to
`#ai-gateway-dev-alerts` Slack only.

**Routing tiers**:

  - **page** — operator gets paged. Reserved for customer-facing
    breakage + irrecoverable data loss.
  - **email/Slack warning** — non-paging, business-hours triage.
  - **dashboard-only** — no notification, just shows up in
    dashboards (informational).

#### Critical alerts (page)

  | Rule name | Expression | For | Routing |
  |---|---|---|---|
  | `gateway_high_error_rate` | `sum(rate(gateway_requests_total{status="failed"}[5m])) / sum(rate(gateway_requests_total[5m])) > 0.05` | 5m | page |
  | `gateway_p95_latency_high` | `histogram_quantile(0.95, sum by (le, provider) (rate(gateway_request_duration_seconds_bucket[5m]))) > 5` | 10m | page |
  | `worker_stats_flush_stalled` | `rate(worker_stats_written_total[5m]) == 0 and rate(gateway_requests_submitted_total[5m]) > 0` | 5m | page |
  | `worker_stats_data_loss` | `rate(worker_stats_data_loss_total[1m]) > 0` | 0s (immediate) | page |
  | `provider_retry_storm` | `sum by (operation) (rate(provider_retry_exhausted_total[5m])) > 0.5` | 10m | page |
  | `gateway_upload_failure_rate_high` | `sum(rate(gateway_upload_total{status="fail"}[5m])) / sum(rate(gateway_upload_total[5m])) > 0.01` | 10m | page |
  | `migration_or_startup_failure` | Direct Sentry page (no Prometheus expression — events tagged `migration_failure` in §11.3) | — | page |
  | `shutdown_flush_failed` | `rate(stats_shutdown_flush_failed_total[5m]) > 0` | 0s | page |

#### Warning alerts (Slack/email)

  | Rule name | Expression | For | Routing |
  |---|---|---|---|
  | `pricing_unpriced_model_appeared` | `increase(pricing_unpriced_total[1h]) > 0` | 1h | Slack `#ai-gateway-ops` |
  | `reconcile_drift_significant_appeared` | `increase(worker_reconcile_drift_total{level="significant"}[1d]) > 0` | 1d | Slack `#ai-gateway-ops` + email operator |
  | `csv_pricing_sync_rejection` | `increase(worker_pricing_sync_outcomes_total{outcome="row_rejected"}[1h]) > 0` | 1h | Slack |
  | `cache_corruption_post_deploy` | `rate(gateway_stats_cache_corruption_total[5m]) > 0` OR `rate(pricing_cache_corruption_total[5m]) > 0` OR `rate(storage_cache_corruption_total[5m]) > 0` | 5m | Slack |
  | `stats_endpoint_cache_hit_low` | `sum(rate(gateway_stats_cache_hits_total[1h])) / sum(rate(gateway_stats_requests_total[1h])) < 0.3` | 1h | Slack (informational threshold) |
  | `rate_limit_block_rate_high` | `sum(rate(gateway_rate_limit_blocked_total[10m])) / sum(rate(gateway_requests_submitted_total[10m])) > 0.05` | 10m | Slack |
  | `job_repeated_failure` | `sum by (job_name) (increase(worker_jobs_processed_total{status="fail"}[15m])) >= 3` | 15m | Slack |

#### Informational (dashboard-only)

Not Prometheus rules — surfaced via dashboard color thresholds:

  - Disk usage warning (>80%) — node_exporter metric, dashboard
    color → red; no alert (operator should see at glance).
  - Process memory > 80% of cgroup limit — Node.js
    `nodejs_heap_size_used_bytes / nodejs_heap_size_total_bytes`
    panel with red threshold at 0.8.

#### Cross-environment notes

- Dev/staging routes never page. Same rules evaluate, but
  Alertmanager's environment-keyed routes silence them in dev.
- The "for" duration on production rules buffers against
  transient flutter (e.g. a single bad CH query shouldn't page).

### 11.6 `/metrics` endpoint

**Path**: `GET /metrics` on BOTH gateway and worker. Worker
exposes it on a separate HTTP server (the worker doesn't host
business routes, but Prometheus needs a scrape target — a
minimal Fastify or `http.createServer` on a side port).

**Authentication**: Stage 11 keeps `/metrics` unauthenticated.
The endpoint reveals operational metadata (no PII, no secrets,
no auth bypass surface), and Prometheus's pull model requires
network reachability between scraper and target. Stage 12
deployment shape places both behind the same private network
boundary; the endpoint is not exposed to the public internet.

**Performance budget**: **< 100 ms wall-clock per scrape**, per
the Prometheus operator-pattern standard. At the current ~220
series total (§11.7), `prom-client`'s `register.metrics()`
serializes in ~5-15 ms on commodity hardware — full order of
magnitude under budget. C15 live e2e includes a smoke test that
pulls `/metrics` and asserts response time.

**Bypass auth + rate-limit plugins**: the `/metrics` endpoint is
registered OUTSIDE the `/v1` scope on the gateway, alongside
`/health` and `/health/ready`. Same exemption as health: scrapers
don't have JWTs and the rate-limit plugin would otherwise
reject them.

**Content-Type**: `text/plain; version=0.0.4; charset=utf-8`
(Prometheus text exposition format, set by `prom-client`).

### 11.7 Cardinality audit

Per CLAUDE.md §6 / cardinality discipline pinned in §11.2 — every
metric below is hand-bounded. Total series count is the sum of
(distinct label combinations) × (instances).

Stage 11 introduces ONE new auto-added label per series:
`instance` (Prometheus scrape target id). With 1 gateway pod + 1
worker pod, this is a × 1 multiplier per metric (each metric
lives on one process only).

#### Counter / gauge series

  | Metric | Labels | Series at launch |
  |---|---|---|
  | gateway_rate_limit_blocked_total | auth_source(2) | 2 |
  | gateway_requests_submitted_total | provider(1)×auth_source(2) | 2 |
  | gateway_requests_total | provider(1)×status(3)×auth_source(2) | 6 |
  | gateway_stats_cache_corruption_total | period(3) | 3 |
  | gateway_stats_cache_errors_total | period(3)×op(2) | 6 |
  | gateway_stats_cache_hits_total | period(3) | 3 |
  | gateway_stats_cache_misses_total | period(3) | 3 |
  | gateway_stats_requests_total | period(3)×auth_source(2) | 6 |
  | gateway_upload_total | provider(1)×status(3) | 3 |
  | pricing_cache_corruption_total | provider(1) | 1 |
  | pricing_unpriced_total | provider(1) | 1 |
  | provider_retry_attempt_total | provider(1)×operation(5) | 5 |
  | provider_retry_exhausted_total | provider(1)×operation(5) | 5 |
  | stats_emit_failed_total | reason(4) | 4 |
  | stats_shutdown_flush_failed_total | reason(1) | 1 |
  | storage_cache_corruption_total | reason(2) | 2 |
  | worker_jobs_processed_total | job_name(2)×status(4) | 8 |
  | worker_poll_stale_outcomes_total | outcome(4) | 4 |
  | worker_pricing_sync_outcomes_total | outcome(4) | 4 |
  | worker_reconcile_drift_total | level(3) | 3 |
  | worker_stats_data_loss_total | — | 1 |
  | worker_stats_parse_failed_total | — | 1 |
  | worker_stats_repush_total | — | 1 |
  | worker_stats_written_total | — | 1 |

Subtotal: **76 counter/gauge series.**

#### Histogram series

Each histogram emits `_bucket{le}` + `_sum` + `_count`. The
`_bucket` lines explode the series count: N buckets per
combination. `prom-client` defaults to 12 buckets unless we set
custom ones (C2 picks per-metric buckets — fal latency is ~100ms-30s
range, upload size is bytes 1KB-25MB).

Series formula: `combinations × (buckets + 2)` for the +2 of
_sum + _count.

  | Histogram | Combinations | Buckets | Series |
  |---|---|---|---|
  | gateway_request_duration_seconds | provider(1)×status(3) = 3 | 12 | 42 |
  | gateway_upload_bytes | provider(1) = 1 | 12 | 14 |
  | gateway_upload_duration_seconds | provider(1) = 1 | 12 | 14 |
  | worker_jobs_duration_seconds | job_name(2) = 2 | 12 | 28 |

Subtotal: **98 histogram series.**

#### Auto-emitted prom-client defaults

`prom-client`'s `collectDefaultMetrics()` adds ~13 standard Node.js
metrics (process_cpu_seconds_total, nodejs_heap_*, etc.) each as
1 series (no labels by default) × 2 processes = **~26 series.**

#### Total Stage 11 budget

**~200 series** at launch (76 + 98 + 26).

**Overrun threshold**: 1000. We have 5× headroom for Stage 12+
additions before getting close. If a future PR adds a metric and
total goes over 500, the PR should justify the cardinality.

**Forbidden labels** (enforced in code review, not at runtime):
`project_id`, `request_id`, `model`, `user_id`, free-form
user input. Each violation would multiply the affected metric
by the number of distinct values — pathological growth.

---

## 12. Безопасность

- TLS через Cloudflare.
- `FAL_API_KEY` (default) — в env прокси.
- `projects.fal_api_key` (override) — plain text в Postgres на старте. TODO: pgcrypto когда появится первый override.
- Наши API-ключи — только хэши в БД. Полный ключ виден владельцу один раз.
- SQL — параметризованные.
- Body limit: 20 MB на upload, 1 MB на остальные.
- `@fastify/helmet` для security-заголовков.
- CORS:
  - Для мобилок не нужен.
  - Для бэкендов с web-частью — добавим `projects.allowed_origins` когда понадобится.

---

## 13. Деплой

> **Operator playbook**: `docs/server-setup.md` is the exact-commands
> layer that walks an operator from a fresh VPS to a running prod
> deployment. This section is the *why* and *what*; the playbook is
> the *how*. If they disagree, this section wins and the playbook is
> a bug.

### 13.1 Окружение

Только **prod** на старте. Single VPS, provider-agnostic. Reference
spec:

  - **CPU**: 4 vCPU
  - **RAM**: 8 GB
  - **Disk**: 80+ GB SSD, NVMe preferred (ClickHouse is I/O-bound)
  - **Network**: public IPv4 (IPv6 optional)
  - **OS**: Ubuntu 24.04 LTS (or Ubuntu 22.04 / Debian 12 if pinned)

Hetzner Cloud CPX31 (€16.59/mo) is the reference plan. Operator can
substitute any VPS that meets the spec — `docs/server-setup.md §1`
documents both paths.

Staging — позже на отдельном VPS. The Sentry + Alertmanager wires
already distinguish staging from production via the `environment`
external label (§11.5 routing pivot), so a future staging VPS slots
in without code change.

### 13.2 Docker Compose

Two-file overlay pattern: the same `docker-compose.yml` powers dev,
and `docker-compose.prod.yml` adds prod-only deltas. Daily ops
chain both files explicitly.

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  --profile observability up -d
```

Wrapped in `ops/scripts/up.sh` so operators never type the long form.

Services in prod (after overlay):

  | Service | Replicas | Public port | Notes |
  |---|---|---|---|
  | `gateway` | 1 | — | Single replica until TODO #45 lands rolling deploys. Reached only via Caddy reverse proxy |
  | `worker` | 1 | — | Singleton scheduler — running 2× would re-fire jobs |
  | `postgres` | 1 | — | Docker volume, daily pg_dump → S3 |
  | `redis` | 1 | — | Ephemeral — buffer + cache, no durable state |
  | `clickhouse` | 1 | — | Docker volume, weekly BACKUP → S3 |
  | `caddy` | 1 | 80, 443 | The only public-facing container |
  | `prometheus` | 1 | — | Scrapes gateway + worker internally |
  | `alertmanager` | 1 | — | PagerDuty / Slack out |
  | `grafana` | 1 | — | Behind Caddy basic auth on `grafana.<domain>` |

The prod overlay's two jobs:

  1. **Strip host port exposure** from postgres / redis / clickhouse /
     prometheus / alertmanager / grafana — they bind to the docker
     network only. The dev compose maps them to localhost ports for
     `psql` / `redis-cli` ergonomics; production removes that.
  2. **Add the `caddy` service** with the host's 80 + 443 mapped.
     `docker-compose.yml` has no caddy because dev hits gateway
     directly on `localhost:3000`.

**Compose env-override gotcha.** The dev `docker-compose.yml` sets
hardcoded dev credentials under `environment:` for the gateway and
worker services (`POSTGRES_URL=postgres://gateway:gateway@…`). Per
Compose merge semantics, `environment:` overrides `env_file:`, so
just chaining the prod overlay still leaves those dev URLs in effect
— including for one-shot containers like `docker compose run --rm
gateway pnpm migrate:all`. The prod overlay **must** clear those
overrides (`environment: { POSTGRES_URL: null, REDIS_URL: null,
CLICKHOUSE_URL: null }` for both gateway and worker) so the
operator's `.env` values win. C1 ships this; before C1 lands, any
manual `docker compose run` on the prod host will try to connect
with dev credentials and fail.

**`gateway` multi-replica wiring** stays at `replicas: 1` for the
entire Stage 12 ship. The §13.5 "simple recreate" strategy doesn't
need a second replica, and Docker Compose (non-Swarm) does not
honor `deploy.replicas` anyway — the wire-up belongs to TODO #45
where rolling restart needs it AND the Caddyfile changes to point
at multiple distinct upstream services. Documenting this here
because every "no-op until TODO #45" override in compose has caused
a footgun in past projects: the override silently doesn't work,
operators think it does, and the bug is discovered during the
incident the override was supposed to prevent.

### 13.3 Reverse proxy — Caddy

**Caddy 2.x** is the only public-facing container. Choice over nginx:

  - **Automatic Let's Encrypt** — no certbot cron, no renewal alarms.
    On boot Caddy probes ACME and issues / renews certs in-process.
  - **Config file is one-line per route** vs. nginx's verbose
    `server { listen 443 ssl; ... }` blocks. Less to break.
  - **Built-in `reverse_proxy` load balancer** with active health
    checks (`health_uri /health interval 5s`). For TODO #45 (rolling
    deploys) this is the failover mechanism — no separate haproxy /
    upstream-block dance.
  - **Built-in basic auth** for ops UIs (Grafana). One line:
    `basicauth /* { admin <bcrypt-hash> }`.

Public routes:

  | Hostname | Backend | Auth | Notes |
  |---|---|---|---|
  | `api.<domain>` | `gateway:3000` (Docker Compose DNS, single replica today) | per-request JWT or API key | App traffic. TODO #45 swaps in multi-upstream when rolling deploys land |
  | `grafana.<domain>` | grafana | Caddy basic auth | Ops dashboard; ssh tunnel is the fallback if basic auth is mis-set |

Caddy **also blocks** `/metrics` + `/v1/metrics` at the edge with
HTTP 404. Defense in depth: the app layer keeps `/metrics`
unauthenticated (§11.6) so Prometheus can scrape inside the docker
network, but external scrapes from the internet are silently
refused. Prometheus / Alertmanager themselves never have a public
hostname — operator access goes through ssh port-forwarding (recipe
in `docs/server-setup.md` Appendix A).

`Caddyfile` lives in git at `ops/caddy/Caddyfile`. Mounted read-only
into the caddy container. UI / API edits to caddy are not
persisted by design — same dashboards-as-code policy as §11.4
Grafana.

### 13.4 CI/CD

**Trunk-based**. Two GitHub Actions workflows.

**PR workflow** (`.github/workflows/ci.yml`):
  - Trigger: PR open / sync against any branch.
  - Steps: checkout → `pnpm install --frozen-lockfile` → start
    `postgres`, `redis`, `clickhouse` services only (NOT
    `--profile observability` — that pulls 3 more images and adds
    ~60s of CI time for no gain; the unit/integration suite
    doesn't need Prometheus/Grafana/Alertmanager) →
    `pnpm migrate:test:all` → `pnpm lint && pnpm tsc --noEmit && pnpm test`.
  - Required check on `main`. PR can't merge unless green.
  - Live tests (`*.live.test.ts`) stay gated — `FAL_LIVE_TEST` and
    `OBSERVABILITY_LIVE_TEST` are NOT set in CI; live tests run
    locally / manually only.

**Deploy workflow** (`.github/workflows/deploy.yml`):
  - Trigger: push to `main` (i.e. PR merge).
  - Steps: `docker buildx build --platform linux/amd64,linux/arm64
    --push` → push image to `ghcr.io/<org>/ai-gateway` tagged with
    both `main` and the commit SHA → ssh to prod host → run
    `/opt/ai-gateway/ops/scripts/deploy.sh`.
  - Multi-arch build keeps decision A (provider-agnostic VPS) honest
    — operators on ARM boxes (Hetzner CAX31, Oracle Free Tier
    Ampere, AWS Graviton) pull the right manifest automatically.

`deploy.sh` (lives in git, runs on host) is the single deploy
script — manual operator-driven deploys use the same script. It:

  1. **Pre-condition + .env-extraction**: `[[ -f .env ]]` exits 1
     with actionable error if missing. Then grep-extracts
     `PROD_API_URL` from `.env` (with whitespace trim + optional
     quote-strip) — NOT `source .env`, because shell-source would
     mangle bcrypt hashes via `$VAR` expansion (C1.1 B-2 fix).
  2. **Env-guard**: `: "${PROD_API_URL:?must be set...}"` aborts
     non-zero immediately if PROD_API_URL is unset OR empty.
  3. `chmod 600 .env` — re-assert ownership; defensive.
  4. `git fetch origin main && git reset --hard origin/main` —
     sync the repo checkout on host so config files (Caddyfile,
     compose overlays, rule files) match the deployed image.
     **Footgun: this rewrites `deploy.sh` itself.** Bash reads
     scripts via `lseek`, so a same-deploy script edit could
     silently corrupt subsequent reads. TODO #48 documents the
     `exec "$0" "$@"` fix pattern, deferred until needed.
  5. `docker compose -f docker-compose.yml -f docker-compose.prod.yml
     pull` — fetch new image.
  6. `docker compose -f docker-compose.yml -f docker-compose.prod.yml
     run --rm gateway pnpm migrate:all` — migrations BEFORE app
     containers restart, so a failed migration never starts the new
     code. Per §13.2 the prod overlay nulls out the dev env URL
     overrides, so this run picks up the operator's `.env` values.
  7. `docker compose -f docker-compose.yml -f docker-compose.prod.yml
     --profile observability up -d` — recreate containers with new
     image.
  8. **Post-deploy health check**: retry loop, 30 attempts × 2s
     sleep, `curl -fsSL --max-time 5 "${PROD_API_URL%/}/health"`
     per attempt. Best-case ~60s wall (fast-fail connect-refused),
     worst-case ~210s (every attempt hits curl timeout). Tolerates
     first-deploy Let's Encrypt cert issuance (5-30s). On
     exhaustion, runs one diagnostic `curl -v` so the operator
     sees the exact failure mode (DNS / TLS / 5xx) before exit 1.

`PROD_API_URL` is the **full** health-check URL (e.g.
`https://api.example.com`). The script appends `/health` so the URL
must NOT already include a path component. Stored as an env var on
the host (`.env`) AND as a GitHub Actions secret (CI exports it
before ssh-running `deploy.sh`).

GitHub Actions secrets required (set in repo Settings → Secrets):
`PROD_HOST` (VPS public IP or hostname — NO `user@` prefix; the
deploy workflow's appleboy/ssh-action splits username into a
separate `username: deploy` field), `PROD_SSH_KEY` (private key
of the CI-only `deploy` ssh user on the host — NOT the operator's
personal key), `GHCR_TOKEN` (GitHub PAT with `write:packages`),
`PROD_API_URL` (passed through ssh as an env var so `deploy.sh`
can do the post-deploy smoke).

**Rollback**: revert the bad commit on `main`, push, deploy fires
automatically with the reverted code. Window ~3-5 min from "I
noticed" to "previous version live again". Acceptable for pilot;
revisit when Stage 13 graduates to multi-customer SLA.

### 13.5 Deploy mechanics — simple recreate

Stage 12 ships **simple recreate** (`deploy.sh` step 4 above).
The gateway container is stopped and recreated in place — 5-10
seconds where the old process is gone and the new one isn't yet
listening on :3000. Caddy returns 502 to in-flight requests
during that window.

**Pilot tolerates this** because:

  - Mobile clients retry queue calls transparently (the queue API
    is idempotent by design — `/v1/queue/status` is GET, `submit`
    is best-effort but a duplicate submit just creates two
    request_ids which we de-dup at billing).
  - Worker downtime is unavoidable anyway (singleton scheduler,
    `replicas: 1`). The scheduler is back-pressure-tolerant —
    next tick picks up where the previous one stopped.
  - Deploy cadence is one deploy / few days, off-hours during
    pilot.

**Migrate to rolling restart** when TODO #45 triggers fire:
sustained RPS > 5, customer-visible 502 correlated with deploy
timestamps, or Stage 13 multi-customer SLA. Plan + script shape
documented in TODO #45 (~50-line bash, leverages the already-
shipped `gateway: replicas: 2` overlay + Caddy active health
checks).

**Worker singleton invariant.** `docker-compose.prod.yml` pins
`worker: replicas: 1`. Running two workers would re-fire every
scheduled job (poll-stale-jobs would double-poll fal, flush-stats
would double-flush). The constraint is enforced by the compose
file; we have no distributed lock layer. When Stage 14+ wants
worker HA, options are (a) leader election via Redis SETNX lease,
(b) Postgres advisory locks per job-name, (c) extract jobs to a
proper queue (Resque / BullMQ). MVP defers all three.

### 13.6 Secrets

`.env` lives at `/opt/ai-gateway/.env`, edited manually by the
operator via SSH. `chmod 600`, owned by the `deploy` user.

**Why not CI-injected secrets, SOPS, Vault:**

  - **CI-injected** would require CI to know prod secrets — bigger
    blast radius if the CI account is compromised. Manual operator
    edit keeps CI scope to *image push* + *ssh deploy trigger*; CI
    never sees `FAL_API_KEY` or `SENTRY_DSN`.
  - **SOPS** requires an age key on the host AND in the operator's
    laptop, with a key rotation story. Real benefit (audit trail,
    multi-operator) doesn't apply at single-operator pilot scale.
    Revisit when Stage 14+ adds a second operator.
  - **Vault** is overkill for ~6 secret keys on a single host.

The trade-off: secrets are in plaintext on the host disk. Mitigated
by (a) `chmod 600` + `deploy` user, (b) only the operator has SSH
access, (c) `.env` is `.gitignored` (verified with `git check-ignore`).
When Stage 14 adds a second operator OR brings up staging, revisit
this decision.

### 13.7 Backup

S3-API object storage as the backup target. **Default: Backblaze
B2** ($0.005/GB storage, no per-request egress fee for our usage
pattern). Reference / setup walked through in
`docs/server-setup.md §11`.

  - **Postgres**: `pg_dump | gzip | rclone rcat` daily at 03:00 UTC,
    streamed direct to B2 (no `/tmp` staging — multi-GB dumps would
    exhaust the 8 GB box's tmpfs). Retention 30 days via B2
    lifecycle rule.
  - **ClickHouse**: C4 picks **option (a) `BACKUP TO S3(...)` direct**
    (closes TODO #46). CH writes the .zip artifact straight to B2 via
    a per-statement S3 URL + B2 credentials — no rclone, no local
    staging on the host. Weekly at 04:00 UTC Sunday. Retention 30
    days via B2 lifecycle rule.
    Rationale:
    - Native CH feature; no extra binary (`clickhouse-backup` CLI)
      to install + maintain inside or alongside the CH container.
    - Single failure surface: dump + upload errors land in CH
      server logs, not split across two tooling layers.
    - Pilot scale (~2 GB/month CH growth) doesn't need
      `clickhouse-backup`'s incremental / differential support;
      weekly full snapshot is fine.
    - Credentials passed via heredoc-piped query (not command-line
      args) so they don't appear in `ps aux` output. They DO land
      in CH's query log if `query_log` is enabled — acceptable for
      pilot (operator-only host access; query log not externally
      shipped).
  - **Restore drill**: monthly, by hand. Pull yesterday's pg
    backup, restore into a scratch container, run a count(*) on
    `projects`. A backup that hasn't been restored is wishful
    thinking.

**Alternates** (drop-in via different rclone remote — one-line
swap in the backup scripts):

  - **Cloudflare R2** — $0.015/GB but zero egress; better if
    restore drills happen frequently.
  - **Hetzner Storage Box** — €3/mo per 1 TB, cheapest absolute,
    but **same-region risk** when VPS is also Hetzner (regional
    outage takes both down).
  - **AWS S3 / Wasabi / DigitalOcean Spaces** — same S3 shape,
    pick on operator preference.

### 13.8 Sentry + PagerDuty wire

**Sentry**: single project, environment tag (`SENTRY_ENVIRONMENT`
env) splits prod / staging. DSN goes in `.env` on the host.
Sentry transport is conditional on `SENTRY_DSN` being non-empty
(Stage 11 C5). `sendDefaultPii: false` is **forced in our init
code** (`packages/core/src/observability/sentry.ts`) — the Sentry
wizard's onboarding snippet sets it to true, which would defeat
our `beforeSend` PII guards. Operator override of this flag via
env is intentionally NOT supported.

**PagerDuty**: placeholder until the first incident drill.
`ops/alertmanager/routes.yaml` uses env-substituted
`${ALERTMANAGER_PAGERDUTY_KEY}` + `${ALERTMANAGER_SLACK_OPS_URL}` +
`${ALERTMANAGER_SLACK_DEV_URL}` (Stage 12 D1.1 — the original Stage
11 ship had hardcoded `STAGE12_TODO_*` placeholder strings that
would have been silently restored by every `deploy.sh git reset
--hard`). The Alertmanager container boots with
`--config.expand-env=true` so vars expand at startup. Production
Alertmanager starts up green with empty vars but PagerDuty
deliveries fail-loud on first attempt — by design. Operator's first
task once a PagerDuty service exists is editing `.env` to set the
three vars and `docker compose restart alertmanager`. Documented in
`docs/server-setup.md §13`.

### 13.9 Масштабирование

Код stateless. Готовы:

  - Добавить ещё VPS → балансировщик (Caddy supports `reverse_proxy`
    across multiple upstreams across hosts — same config shape,
    different upstream addrs).
  - Вынести БД на отдельные машины (Postgres / ClickHouse have no
    same-host coupling).
  - Перенести Postgres на Ubicloud / Neon. Requires the connection
    string change in `.env` only; `pg_dump` switches from `docker
    exec` to direct `pg_dump` against the managed endpoint.

Scaling decisions revisit during Stage 13 pilot if traffic or SLA
demands them. Pre-scaling now is premature.

### 13.10 Seeds

Три уровня данных, три способа загрузки:

| Слой | Инструмент | Идемпотентность |
|---|---|---|
| Тесты | программные фикстуры в `beforeEach` (insert → TRUNCATE → insert) | гарантирована изоляцией тестов |
| Dev (local) | `pnpm tsx scripts/seed-dev.ts` | `INSERT ... ON CONFLICT DO NOTHING` |
| Prod | ручной SQL на хосте через `psql` (этап 13 Pilot) | на стороне оператора |

`seed-dev.ts` создаёт **только предсказуемые dev-проекты** (например, `dev-firebase-app`, `dev-server-app`) с фиксированными UUID, и генерит по одному `agw_test_*` ключу на проект, выводя plaintext один раз. Реальные production-проекты в скрипте **не закодированы** — иначе риск случайного выкатывания тестовых ключей в прод.

На MVP первые prod-проекты (включая Cleaner Pro) добавляются вручную SQL'ем в момент пилота. Когда появится веб-админка (вне MVP), сидинг dev-окружения переедет туда.

---

## 14. План разработки

### Этап 0: Подготовка
- [ ] Репозиторий, ARCHITECTURE.md, CLAUDE.md.
- [ ] Локальный docker-compose (Postgres, Redis, ClickHouse).
- [ ] Зарегистрировать домен для API.
- [ ] Sentry проект.

### Этап 1: Скаффолдинг
- [ ] pnpm workspaces, TS strict, Biome, Vitest.
- [ ] Пакеты `shared`, `core`, `gateway`, `worker` (последние два — заготовки на этапах 2+).
- [ ] `docker-compose.yml` для разработки: Postgres, Redis, ClickHouse.
- [ ] Init-скрипты контейнеров создают обе БД при первом старте: `gateway` (dev) и `gateway_test` (тесты), для Postgres и для ClickHouse.
- [ ] `.env.example` с `POSTGRES_URL`, `POSTGRES_TEST_URL`, `CLICKHOUSE_URL`, `CLICKHOUSE_TEST_URL`, `REDIS_URL`, `FAL_API_KEY`.
- [ ] Корневые скрипты: `pnpm migrate` (на dev-БД) и `pnpm migrate:test` (на test-БД).
- [ ] Fastify-сервер с `/health` и `/health/ready`.
- [ ] Dockerfile (multi-stage) для `gateway` и `worker`.

### Этап 2: Auth (JWT + API-key)
- [ ] Drizzle ORM + drizzle-kit, фабрика `createDbClient`.
- [ ] Drizzle-схемы `projects`, `api_keys` + первая миграция (через `drizzle-kit generate`).
- [ ] `pnpm migrate` и `pnpm migrate:test` поверх `gateway` / `gateway_test`.
- [ ] Helpers для test DB (`connectTestDb`, `truncateAllTables`) + `beforeEach` truncate во всех integration-тестах.
- [ ] Redis-фабрика `createRedisClient`.
- [ ] `JwtService` с in-memory JWKS-кэшем (`jose.createRemoteJWKSet`) и Redis-кэшем результата.
- [ ] `ApiKeyService` с SHA-256 хэшем и Redis-кэшем.
- [ ] `scripts/create-api-key.ts` CLI.
- [ ] `scripts/seed-dev.ts` — dev-проекты, идемпотентно (см. §13.6).
- [ ] Fastify plugin `auth` + глобальный error handler `AppError → HTTP`.
- [ ] Тесты на оба пути (JWT с реальным RS256 keypair и моком JWKS; API-key — реальный Postgres `gateway_test` + реальный Redis).

### Этап 3: Pricing + ClickHouse
- [ ] ClickHouse client + Decimal.js + `MetricsRecorder` interface (`observability/metrics/`).
- [ ] CH migration runner (`clickhouse/migrate.ts`) с `_migrations` tracking + smoke-test (re-run = no-op).
- [ ] `request_events` schema (миграция `0000_request_events.sql`) + CLI wiring (`scripts/migrate-clickhouse.ts`, root `migrate:clickhouse[:test]`, `migrate:all`, `migrate:test:all`).
- [ ] CH test helpers (`clickhouse/testing.ts`: `connectTestClickHouse`, `truncateAllClickHouseTables` с исключением `_migrations`).
- [ ] Drizzle-схема `pricing` + миграция `0001_*.sql`.
- [ ] `PricingRepo.findActive(provider, model)` (integration test против gateway_test).
- [ ] `PricingService` с positive/negative cache (DEL unpriced при transition), Decimal.js `calculateCost` с `errorReason` union.
- [ ] `lpopBatch` Redis-утилита (`cache/lpop-batch.ts`) с feature-detect count→loop fallback.
- [ ] `StatsBuffer.emit` (50ms timeout через `Promise.race`, swallow errors, overflow guard, `MetricsRecorder` через DI).
- [ ] `ClickHouseStatsWriter` (batched LPOP через `lpopBatch`, INSERT, re-push на CH-error, data_loss reporting на re-push fail).
- [ ] Gateway onClose hooks (LIFO: db → redis → statsWriter; sub-timeout 5s для drain, swallow + metric).
- [ ] `installShutdownHandlers` (SIGTERM/SIGINT в `index.ts`, 15s overall timeout через `setTimeout.unref()`, exit injected для тестов).

### Этап 4: Provider abstraction + fal.ai
- [ ] `QueueProvider` interface в `packages/core/src/providers/types.ts`.
- [ ] `ProviderAuthError` (500/PROVIDER_AUTH_FAILED) и `ProviderUnavailableError` (502/PROVIDER_UNAVAILABLE) в `shared/errors/`.
- [ ] `FalQueueProvider` scaffolding: ctor с валидацией `baseUrl` через `new URL`, helpers `assertSameOrigin` / `computeBackoffMs` / `retryFetch` в `providers/fal/helpers.ts`.
- [ ] `FalQueueProvider.submit`: POST без retry, Zod-валидация ответа fal, маппинг ошибок.
- [ ] `FalQueueProvider.pollStatus`: GET с retry, full jitter exp backoff, AbortSignal, маппинг status enum.
- [ ] `FalQueueProvider.fetchResult`: GET с retry, raw output pass-through.
- [ ] Live smoke test (gated `FAL_LIVE_TEST=1`): empty-body submit → polling loop → terminal → fetchResult expects 422 (per `docs/fal-api-notes.md`).
- [ ] **Без** `StorageProvider` (Этап 6).
- [ ] **Без** retries для `submit` (non-idempotent, §10.3).

### Этап 5: Queue endpoints
- [ ] D1: docs — explicit URL columns + provider_metadata + metric_emitted_at + error envelope contract + FAL_API_KEY mandatory (this commit).
- [ ] S1: `FAL_API_KEY` mandatory env var в `gateway/config.ts` (Zod `.min(1)`, процесс не стартует без него).
- [ ] S2: error plugin — `request.log.error/warn` для AppError с `cause`, response body unchanged (`{ error: { code, message } }`).
- [ ] S3: `requests` Drizzle schema + миграция + `RequestsRepo` (`create`, `findById(id, projectId)`, `updateStatusAndPolled`, `acquireMetricEmitLock`).
- [ ] S4: `TooEarlyError` (425/`TOO_EARLY`) в `shared/errors/`.
- [ ] S5: `Clock` interface в `shared/clock.ts` + `QueueService` (`submit`/`getStatus`/`getResult`).
- [ ] S6: route `POST /v1/queue/submit` + integration test.
- [ ] S7: route `GET /v1/queue/status/:id` + integration test.
- [ ] S8: route `GET /v1/queue/result/:id` + integration test.
- [ ] S9: метрики `gateway_requests_total` + `gateway_request_duration_seconds`, single-emit guard через `acquireMetricEmitLock`.
- [ ] S10: live e2e smoke (`AGW_LIVE_API_KEY` default path + `FIREBASE_JWT_FOR_LIVE_TEST` дополнительный JWT path).
- **Не в Stage 5**: `/v1/images/upload` (Stage 6), rate limiting (Stage 7), poll-stale-jobs (Stage 8), cancel endpoint (deferred).
- **Открытые решения** (закрыты до старта S5):
  1. Write-order: `provider.submit → INSERT` (orphan risk → TODO #15).
  2. Cross-project access → 404 (info-hiding).
  3. `/status` sync-poll fal (Redis throttle → TODO #16).
  4. MetricsRecorder вызывается уже в S9 (Prometheus экспортер — Stage 11).
  5. `RequestId` branded type — переиспользуем из `shared/ids/`.

### Этап 6: Image upload через fal storage
- [ ] R0: refactor — `retryFetch` / `assertSameOrigin` / `computeBackoffMs` / `isRetryableNetworkError` переезд из `providers/fal/helpers.ts` в `core/http/`. Closes TODO #11. (commit 5848ffa.)
- [ ] D1: docs — §6.5 multipart shape + limits + response shape + error mapping, §9 refinements (file-type lib, `CachedStorageToken` atomic cache, 24h cap on Redis TTL), §11.2 upload metrics (this commit).
- [ ] C1: `StorageProvider` interface (`upload({ apiKey, file, mimeType }) → { url }`) в `core/providers/types.ts`. `FalStorageProvider` scaffolding (ctor с baseUrls, options validation). Class JSDoc явно warning "Bearer vs Key" — token step uses `Key`, upload step uses `Bearer`.
- [ ] C2: token issuance + Redis `StorageTokenCache` (atomic `CachedStorageToken` структура: token + base_url + expires_at вместе; TTL = min(expires_at - 5min, 24h)).
- [ ] C3: upload (step 2): multipart-форвардинг через native FormData, retry policy (step 1 retried 3× full jitter, step 2 НЕ retried — non-idempotent, double-uploaded blob = двойная плата за хранение).
- [x] C4: **SKIPPED** — decision is "reuse `ValidationError` (400)" per D1 open decision #4. No new class, no new code. Reason for rejection goes into `cause` payload + log message — never into response body. Security stance: client doesn't learn WHY their upload was rejected (e.g. "this is actually a .exe disguised as image/png"), only THAT it was. Operators see full reason in logs.
- [ ] C5: MIME-валидация helper в `core/upload/` через `file-type` библиотеку. Allowlist: image/jpeg, image/png, image/webp.
- [ ] C6: route `POST /v1/images/upload` + `@fastify/multipart` plugin с strict limits `{fileSize: 20MB, files: 1, fields: 0, parts: 1}`. Body limit на этот route переопределяет global 1MB.
- [ ] C7: DI wiring (`di.ts` добавляет `FalStorageProvider` + `UploadService`), `app.ts` `AppOptions.uploadService`.
- [ ] C8: метрики `gateway_upload_total{provider, status}` (`success`|`fail`|`rejected`), `gateway_upload_bytes` (histogram), `gateway_upload_duration_seconds` (histogram). Reason rejection НЕ в metric label (cardinality), в log payload.
- [ ] C9: integration тесты route (multipart parsing, MIME rejection through file-type, auth paths, response-shape info-leak guard, **regression**: 2+ files → 400, extra fields → 400, .bin URL не парсится для MIME inference).
- [ ] C10: live e2e gated test (real fal storage upload — tiny PNG, verify access_url is fetchable).
- [ ] C11: sync docs — ARCHITECTURE.md §6.5 + observability-recipes.md (upload section) + docs/fal-api-notes.md (already done in pre-D1 verification).
- **Не в Stage 6**: per-project storage tokens (token minted from env only); upload references in Postgres (fal storage manages lifecycle); resize/conversion (client responsibility).
- **Открытые решения** (закрыты до старта C1):
  1. Token cache stores token + base_url + expires_at АТОМАРНО (один Redis key, JSON value).
  2. MIME-validation: `file-type` library (не hand-rolled — нужно для WebP).
  3. Upload step is non-idempotent → НЕ retried. Token step is idempotent → retried 3× full jitter (same retryFetch как provider).
  4. Error class: reuse `ValidationError` 400 + reason в cause. Не отдельный `UploadValidationError`.
  5. Per-route body limit 20MB через scoped `@fastify/multipart` plugin (global stays 1MB для остальных).
  6. Metrics: 3 status values (`success`|`fail`|`rejected`). Reason rejection — только в log.

### Этап 7: Rate limiting
- [x] A: `RateLimitError` accepts optional `retryAfterSec`; error plugin emits `Retry-After` header. Public-API change in `shared/errors/` committed before D1 so the rest of Stage 7 can rely on it (commit 8aada30).
- [ ] D1: docs — §7.4 expansion (Lua script, registration order, observability), §11.2 + this checklist (this commit).
- [ ] C1: `RateLimitService` — atomic sliding-window Lua via `ioredis.defineCommand`. `consume({projectId, limitRpm, authSource}) → {allowed, retryAfterSec?}`. Constructor takes `defaultRpm` (default 60), `redis`, `clock`, `logger`, `metrics`. Lua script registered once via `defineCommand`; ioredis auto-reloads on `NOSCRIPT`.
- [ ] C2: stress test — 200 concurrent `consume()` with limit=50 must yield exactly 50 allowed + 150 blocked (Lua atomicity regression). + sliding-window correctness, NULL limit → default, Retry-After math, same-ms collision, custom defaultRpm. Runs against `ioredis-mock` which uses fengari to interpret Lua in-process (verified pre-D1). C6 confirms fengari/real-Redis parity.
- [ ] C3: `rate-limit` Fastify plugin — `onRequest` hook with `dependencies: ['auth']`. Reads `request.authContext.project.{id, rateLimitRpm}`, calls `service.consume`, throws `RateLimitError` on block.
- [ ] C4: integration tests — across all `/v1/*` routes (submit, status, result, upload). 429 + Retry-After + envelope. Critical regression: malformed JSON body still counts against rate limit (pins onRequest ordering: rate-limit BEFORE body parsing).
- [ ] C5: metrics — `gateway_rate_limit_blocked_total{auth_source}` from plugin (no project_id label); structured warn log with `event: 'rate_limit_blocked'` from service (has projectId). Docs sync in `observability-recipes.md` (block rate, alert thresholds).
- [ ] C6: live e2e (gated `FAL_LIVE_TEST=1`) — burst N+1 requests against real Redis; downstream services mocked (test purpose is rate-limit semantics, not fal cost). Timing assertion: Retry-After in `(0, 60]` seconds; do NOT wait the full 60s in-test.
- **Не в Stage 7**: "unlimited" tier (TODO #26 trigger: admin/internal project request); custom window sizes per project (60s hard-coded); rate-limit on `/health` (auth plugin doesn't cover it, plugin chain doesn't apply).
- **Открытые решения** (закрыты до старта C1):
  1. `defaultRpm` via constructor option, hardcoded 60 (Stage 12 wires env if needed).
  2. Counter from plugin (request-scope, auth_source); log from service (projectId, cardinality-safe metric vs operator-readable trace).
  3. Unique member suffix: `crypto.randomBytes(4).toString('hex')` (cheaper than `randomUUID`).
  4. NULL `rate_limit_rpm` → default. Unlimited tier deferred (TODO #26).
  5. `/health` stays public + un-rate-limited.

### Этап 8: Worker — базовые job'ы

**Scheduler choice** — `setInterval` для MVP (zero deps, interval-based jobs only). Stage 9 добавляет `node-cron` для daily jobs (`sync-fal-pricing` `'0 6 * * *'`, `reconcile-fal-usage` `'30 6 * * *'` — см. §8.1 cron rationale). Гибридная стратегия: каждый job знает свою cadence (interval vs cron), один Scheduler с двумя методами (`schedule` + `scheduleCron`), общий in-flight mutex / stop() / metric labels.

**Single-process invariant** — Worker × 1 per ARCHITECTURE.md §13.2. Per-job in-flight mutex живёт в-памяти Scheduler'а. Multi-process scaling требует distributed lock — TODO #27 trigger 2+ replicas.

**Job result discipline** — 4 bounded outcomes для `worker_jobs_processed_total{status}`:
- `success` — все операции OK
- `partial` — частичное выполнение (some rows errored but job made progress)
- `skipped` — nothing_to_do OR overlap (previous tick still running)
- `fail` — upstream query / infrastructure failure

Dashboards (Stage 11) рисуют ratio of statuses per job_name.

- [x] D1: docs — §10.4 expansion (row-selection, per-row outcomes, job-level result), §11.2 new worker metrics, §14 checklist.
- [x] C1: `packages/core/src/jobs/` scaffolding — `Job` interface, `Scheduler` primitive (setInterval-based, per-job in-flight mutex, consecutive-failure counter with warn-log 'job_continuously_failing' at >5, exception catch → status='fail', metric emission per tick). 18 tests.
- [x] C2: `flush-stats-job.ts` — thin wrapper over `ClickHouseStatsWriter.drainOnce`. Loops until empty OR wall-time cap OR maxIterations cap (per C4 review). JSDoc invariant on empty-buffer > cadence regularity. 24 unit tests.
- [x] C3: `poll-stale-jobs-job.ts` + `RequestsRepo.findStaleInFlight` + shared `emitTerminalMetricsIfFirst` helper (extracted from QueueService so both route + sweeper emit identical labels). Race regression test pinned at unit AND integration layers. 18 unit + 10 integration tests (incl. disabled-project regression pin).
- [x] C4: worker entry point — config.ts (Zod, all WORKER_* defaults from `WORKER_DEFAULTS`), di.ts (`WorkerDeps` reuses core `ShutdownLifecycle`), index.ts (top-level try/catch + eager parallel `pingInfrastructure` per C4 review). Extracted lifecycle primitives (drain helper + signal handler) to `packages/core/src/lifecycle/` so gateway becomes a thin adapter. 18 worker tests.
- [x] C5: `Dockerfile` (single image, two entry points via `command:` override; tsx in runtime per the `main: ./src/index.ts` convention) + `docker-compose.yml` gateway + worker services with `depends_on: condition: service_healthy`.
- [x] C6: integration tests for both jobs against real Postgres + real ClickHouse + ioredis-mock. Race-test integration pin: 20 parallel `acquireMetricEmitLock` calls → exactly one wins under real MVCC.
- [x] C7: live e2e (`FAL_LIVE_TEST=1`) — real fal submit → backdate row → sweeper picks up, polls fal, marks terminal, emits metric exactly once. Additional ancient-row test: stub provider that throws on call, sweeper still marks `timeout` (proves no fal call). Both pass. `docker compose up -d` validated: 1 event LPUSH'd on stats:buffer → drained to ClickHouse within one 5s tick.
- **Не в Stage 8**: `sync-fal-pricing` / `reconcile-fal-usage` (Stage 9), distributed-lock multi-process worker (TODO #27), composite index on `findStaleInFlight` query (TODO #28).
- **Открытые решения** (закрыты до старта C1):
  1. setInterval over node-cron — Stage 9 adds cron alongside.
  2. Jobs in `packages/core/src/jobs/`; worker imports.
  3. Sweeper interval 300s per §10.4 (NOT 60s — 5× load with marginal benefit).
  4. One Dockerfile, `command:` differs per service.
  5. `JobResult.status` 4-bounded for Stage 11 dashboarding.
  6. Per-row error → continue iteration; job-level `partial`.
  7. Limit 50/tick — JSDoc invariant against naive bumping.
  8. Single-process Scheduler — multi-process deferred to TODO #27.

### Этап 9: Worker — fal.ai интеграция (manual-workflow MVP)

**Stage 9 C4 scope pivot**: D1's original design assumed fal
publishes structured pricing + usage APIs. C4 real-curl
discovery proved neither exists publicly (see §8.1 / §8.4
notes + `docs/fal-api-notes.md` + `docs/integration-lessons.md`
Lesson 5). MVP ships an **operator-curated manual workflow**
instead of automated cron-driven jobs.

What survived from D1:

  - `Scheduler.scheduleCron` (C1) — primitive ships and stays
    in core for future use. JSDoc explicitly marks it
    "reserved for future daily jobs once an automation source
    appears."
  - `billing_reconciliation` table (C2) — schema is correct
    for both manual entry and future automated reconcile.
  - Pricing side-channel PK + repo extensions (C3) — manual
    rows + auto rows still coexist; sync still goes via
    `upsertAutoRow`.

What got cut: the automated cron jobs (`SyncFalPricingJob` /
`ReconcileFalUsageJob`), the four-level pricing drift detection
(no automated source to drift FROM), the orphan-detection
closure path for #15 (no fal Usage API to enumerate billed
request_ids).

- [x] D1: docs (original D1 with auto-sync design — superseded by
  Stage 9 C4 pivot below). Kept for archaeology; the §8.1 / §8.4
  ARCHITECTURE.md sections are the current truth.
- [x] C1: `Scheduler.scheduleCron({ job, expression })` — node-cron
  integration. Same mutex/JobResult/metric labels as `schedule`.
  6 tests; 25 total in scheduler.test.ts. **Status:** primitive
  ships; no consumer in Stage 9 (reserved for future). JSDoc
  documents the unused state.
- [x] C2: `billing_reconciliation` table + migration +
  `BillingReconciliationRepo`. pgEnum `drift_level`, period_date
  UNIQUE, JSONB details with Zod-on-read .passthrough(). 17
  integration tests. (Post-pivot note: schema is still correct;
  orphan_count column stays even though orphan detection isn't
  wired — operator can manually populate `details.orphans` via
  SQL if they ever do the cross-reference by hand.)
- [x] C3: Pricing side-channel PK migration + repo extensions
  (`upsertAutoRow`, `findBySource`, `lastSyncAt`). 18 integration
  tests. (Post-pivot note: `lastSyncAt` is now audit-only,
  not driving F1 startup catchup — see §8.1.)
- [x] C4: real-curl discovery proving fal does NOT expose
  pricing/usage REST APIs publicly. Findings persisted in
  `docs/fal-api-notes.md` (curl outputs, paths probed, auth
  schemes tried) + Lesson 5 in `docs/integration-lessons.md`.
  ARCHITECTURE.md §8.1 / §8.4 / §14 rewritten under the
  manual-workflow truth. **PAUSE — rewrite review.**

- [x] C5: `SyncFalPricingFromCsvJob` + hand-written CSV parser.
  Takes CSV path, Zod-validates rows, upserts via
  `pricingRepo.upsertAutoRow`. **NOT scheduled — CLI-triggered
  only**. Per-row outcomes (`inserted`/`updated`/`unchanged`/
  `row_rejected`). Manual rows never touched. **Duplicate
  handling: REJECT BOTH** (post-review change from initial
  "first wins") — money-related data warrants conservative
  semantic. 33 tests (17 parser unit + 16 integration).
- [x] C6: `docs/operator-runbook.md` — 6 detailed sections
  (monthly cadence steps with shell + SQL examples, CSV format
  spec, 7 common error remediation guides, manual SQL override
  templates with read-preference SQL, drift troubleshooting
  with 3 concrete causes, where-to-find-logs with event tags +
  PromQL placeholders). Plus `README.md` documentation map.
  CLI smoke test scripts/sync-pricing-from-csv.test.ts (4
  tests via child_process spawn).
- [x] C7: `ReconcileFromManualEntryJob` + CLI. CLI:
  `pnpm reconcile:enter-manual <YYYY-MM-DD> <fal-billed-usd>
  [--note "..."]`. ClickHouse aggregate over `request_events`
  with status filter (`completed`/`failed`/`timeout` —
  billable; `queued`/`in_progress` excluded). 3-level drift
  threshold (silent <1%, moderate 1-5%, significant >5%).
  **Idempotency-with-history** (variant B): re-runs preserve
  previous snapshot in `details.history[]` audit array.
  `details` JSONB shape pinned: `{ source: 'manual_cli',
  entered_at, cli_version, operator_note?, history?: [...] }`.
  CLI exit codes: 0/1/2 differentiating success / transient
  infra / permanent operator error. ATTENTION block for
  significant drift. 20 tests (14 job integration + 6 CLI smoke
  + 3 polish tests for ATTENTION/no-ATTENTION/env-missing).
- [x] C8: CLI registration confirmation. `pnpm sync:pricing-from-csv`
  + `pnpm reconcile:enter-manual` aliases at root + scripts/
  package. **`worker/di.ts` unchanged** — no scheduled C5/C7
  jobs, no F1 catchup (per pivot). Registration-chain smoke
  test scripts/cli-registration.test.ts (2 tests).
- ~~C9: live e2e~~ — **REMOVED**. No fal API to call live;
  CSV-fixture tests in C5 + ClickHouse integration tests in
  C7 cover end-to-end behavior at the layer that matters.
- [x] C10: closure docs — this commit. §14 checklist marked
  done, Stage 9 closure report appended below.

- **Не в Stage 9 (после pivot)**: всё что зависело от fal API —
  automated price sync, automated usage reconcile, orphan
  detection через fal Usage API. Tracked in NEW TODO #40 ("fal
  Pricing/Usage API когда появится"). Until fal exposes a
  programmatic billing surface, the manual workflow is the
  only one that works.
- **D1 decisions A–I survival audit** (each item: explicit
  status — `SURVIVED` / `REVISED` / `CUT` — plus what changed):

  | # | Decision | Status | Notes |
  |---|---|---|---|
  | A | Side-channel PK для pricing — `(provider, model, unit, source)` | **SURVIVED** | Shipped in C3. Manual + auto rows coexist; PricingService.getPrice prefers manual. Test pin in pricing-repo.test.ts. |
  | B | `drift_level` как pgEnum (не Drizzle text-enum) | **SURVIVED** | Shipped in C2 (billing_reconciliation table). Test pin: raw INSERT with 'unknown_level' rejected. |
  | C | `lastSyncAt` success-only invariant | **REVISED** | Method ships in C3 and the success-only invariant still holds at the repo layer. **What changed**: was driving F1 startup catchup; now audit-only since F1 is cut. Operator reads it from the runbook to answer "когда последний раз импортировали CSV?" |
  | D | C5 edge case tests for automated drift detection (zero-division, negative drift, new-model insert, removed-model warn) | **CUT** | No automated drift detection in CSV-import workflow — operator intent is explicit; whatever's in the CSV IS the intent. **Replaced by**: CSV-validation edge cases (malformed rows, duplicate keys within file, unknown columns, BOM-prefix). Tests land in C5. |
  | E | Orphan check via Postgres requestsRepo (NOT ClickHouse) | **CUT** | No fal Usage API → no list of fal-billed request_ids to cross-reference. RequestsRepo.findByExternalIds method NOT added in Stage 9. Returns when TODO #40 triggers and reconcile-fal-usage ships. |
  | F1 | Startup catchup (worker boot checks lastSyncAt; runs sync if stale) | **CUT** | No automated sync to catch up to. Worker boots straight into Stage 8 scheduled jobs (flush-stats + poll-stale). |
  | F3 | Manual trigger CLI (operator-invoked sync) | **REVISED — promoted** | Was the backup path alongside the cron primary. **Now THE primary path** — `pnpm sync:pricing-from-csv` (C5) is the only way pricing data lands in the table. |
  | G | Strict UTC calendar yesterday for reconcile window | **SURVIVED** | Operator passes `YYYY-MM-DD`; C7 job converts to `[00:00:00.000Z, 23:59:59.999Z]` UTC. Idempotent per-day via period_date UNIQUE + upsertByPeriod. |
  | H | Orphan detection closes #15 (N≥30 days zero orphans) | **CUT** | Without fal Usage API the orphan-listing input doesn't exist. #15 stays at Stage 8 partial-closure (ancient-row timeout sweeper handles orphans-with-DB-row; orphans-without-DB-row stays open until TODO #40). |
  | I | `source='manual'` immutability | **SURVIVED** | `pricingRepo.upsertAutoRow` hard-codes `source='auto'`; manual rows physically unreachable from sync. Test pin "manual row coexists and is NEVER touched by upsertAutoRow" already in pricing-repo.test.ts.

  Tally: **5 SURVIVED, 2 REVISED, 4 CUT** (out of 11 numbered items — F1 and F3 counted separately).

#### Stage 9 closure report

**Pivot acknowledgement.** D1 designed automated cron-driven
`SyncFalPricingJob` + `ReconcileFalUsageJob` consuming fal's
Pricing + Usage APIs. C4 real-curl discovery (2026-05-19)
proved fal does NOT publicly expose those APIs at any URL or
auth scheme. Stage 9 shipped operator-curated manual workflow
instead — CSV import for pricing, CLI manual entry for
billing reconciliation. The schema + repo work from C2/C3 is
correct for both manual and future-automated paths; only the
job implementations differ.

**Stage 9 final stats:**

  - 17 commits (D1 + C1 + C1-polish + C2 + C2-polish + C3 +
    C3-polish + C4-discovery + C4-pivot + C4-inline-fixes +
    C5 + C6 + C7-followup-Lesson6 + C7 + C7-polish + C8 + C10)
  - **848 tests pass** (was 754 at start of Stage 9, +94 net)
  - Lint + typecheck clean (4 pre-existing errors only)
  - 4 new TODOs (#34 cron dual-dep cleanup, #38 PromQL recipes
    moved to Stage 11, #39 lexicographic source ordering, #40
    fal Pricing/Usage API when available, #41 history[] growth)
  - 4 new integration-lessons entries (Lesson 5 fal-API-not-exists,
    Lesson 6 vitest-CJS-interop, Lesson 7 CH-INSERT-batching,
    Lesson 8 null-vs-undefined-default)

**Original D1 plan vs shipped reality:**

  | Element | D1 plan | Shipped | Status |
  |---|---|---|---|
  | `Scheduler.scheduleCron` (C1) | Cron primitive for daily jobs | ✅ Ships in core/jobs/scheduler.ts; JSDoc marks "currently unused, reserved for future" | SURVIVED, as reserved |
  | `billing_reconciliation` table + repo (C2) | Store automated reconcile results | ✅ Table + repo + Zod schema; `details.history[]` added in C7 for manual re-runs | SURVIVED |
  | `pricing` side-channel PK (C3) | Manual/auto coexistence for automated sync | ✅ Migrated; PricingRepo extensions ship | SURVIVED |
  | `SyncFalPricingJob` (C5) | Cron-driven fal Pricing API fetch | 🔄 `SyncFalPricingFromCsvJob` instead — CLI-triggered CSV import | PIVOTED |
  | `ReconcileFalUsageJob` (C7) | Cron-driven fal Usage API reconcile + orphan detection | 🔄 `ReconcileFromManualEntryJob` instead — operator enters fal-billed manually via CLI, ClickHouse aggregate computes drift | PIVOTED (orphan detection dropped) |
  | C9 live e2e | Gated test against real fal Account API | ❌ Removed — no API to call live | CUT |
  | `FalAccountProvider` | New provider class for pricing + usage | ❌ Never written — no API surface to wrap | CUT |
  | 4-level pricing drift detection | Automated drift classification on cron tick | ❌ N/A — CSV is operator-curated; any difference is intentional | CUT |
  | Orphan detection via `requestsRepo.findByExternalIds` | Closes #15 (N≥30 days of zero) | ❌ N/A — no fal Usage API → no list of fal-billed IDs | CUT (#15 stays at Stage 8 partial) |
  | F1 startup catchup | Worker boot checks `lastSyncAt`, fires sync if stale | ❌ N/A — no scheduled sync to catch up to | CUT |
  | F3 manual trigger | Backup CLI alongside cron | 🔄 NOW THE PRIMARY PATH | PROMOTED |

**Ready for Stage 10 (Stats API):**

  - Stage 9 introduces NO new gateway routes; the `/v1/stats/me`
    endpoint Stage 10 will add reads from `request_events` and
    `billing_reconciliation` — both populated by Stage 8 + Stage
    9 paths.
  - `request_events.cost_usd` is the per-request gateway cost
    (Stage 3 + 5 emit). Aggregations by `project_id` + `ts` are
    what `/v1/stats/me` consumes.
  - `billing_reconciliation.drift_*` per day surfaces "our
    estimate vs fal's invoice" — useful for `/v1/stats/me`'s
    "estimated cost — actual at month-end" UI copy.
  - Side-channel pricing (C3) means `getPrice(provider, model)`
    returns the operator-override price when present; per-request
    cost stamping in `request_events` already reflects that.

  Stage 10 starts cleanly. No Stage 9 carry-over needed (the
  4 new TODOs are deferred, not blocking).

### Этап 10: Stats API

`GET /v1/stats/me?period=<24h|7d|30d>` — per-project usage
summary. See §6.6 for the full contract: request shape,
sliding-window period semantics, response shape with `totals`
+ `by_status` + `by_model` (top-10 by request_count + 'other'
rollup) + `rate_limit`, Redis 60s cache, ClickHouse aggregate
query, in-JS top-N reduction, new metrics in §11.2.

- [x] D1: docs — this commit. §6.6 rewritten with full contract,
  response shape sample, caching + performance + aggregation
  notes. §11.2 adds two metrics
  (`gateway_stats_requests_total{period, auth_source}` +
  `gateway_stats_cache_hits_total{period}`). §14 Stage 10
  checklist (this).
- [x] C1: `RateLimitService.readOnlyCheck(projectId, limitRpm)`
  — second Lua script (`ZREMRANGEBYSCORE` + `ZCARD`, NO
  `ZADD`) for non-mutating count. Returns `{ currentRpm,
  limitRpm }`. ZREMRANGEBYSCORE is idempotent cleanup; matches
  the cleanup the next `consume()` would do anyway. **5–6
  tests**: returns 0 for unseen project, returns N after N
  consume calls, does NOT add to ZSET (verified by counting
  after read-only check), respects per-project limit
  override, atomic under concurrent consume+check.
- [x] C2: `StatsRepo` — new repo
  `packages/core/src/repositories/stats-repo.ts`.
  `aggregateByPeriod({ projectId, startDate, endDate }):
  Promise<readonly StatsRow[]>`. ClickHouse `GROUP BY status,
  model` with the §6.6 SQL. Branded ids on input. **6–8
  integration tests** against real CH: empty period, single-
  model, multi-model + multi-status, NULL cost_usd excluded
  from sum but counted in unpriced, project isolation
  (cross-project rows ignored), monthly partition boundary
  query, `LIMIT 1000` cap doesn't bite at realistic scale.
- [x] C3: `StatsService` —
  `packages/core/src/stats/stats-service.ts`.
  `getStats({ projectId, period, limitRpm }):
  Promise<StatsResponse>`. Logic:
    1. Compute `[startDate, endDate]` from `period` +
       `clock.now()` (sliding).
    2. Check Redis cache `stats:{projectId}:{period}` — hit
       returns JSON.parse + metric inc, exit.
    3. Parallel `Promise.all`: `statsRepo.aggregateByPeriod`
       + `rateLimitService.readOnlyCheck`.
    4. JS aggregate: totals pass (request_count, by_status,
       total_cost_usd via Decimal.sum, unpriced_count) +
       by-model pass (group by model, sort DESC by
       request_count, take top 10, rest into "other").
    5. Build response, JSON.stringify, SETEX cache 60s,
       return.
    Decimal arithmetic everywhere monetary. **~10 unit
    tests**: top-N + other rollup with various model counts
    (5, 10, 15), status breakdown sums to request_count,
    Decimal precision in totals, cache hit short-circuits CH
    call, cache miss writes the key, parallel fetch doesn't
    block on slow CH. **PAUSE after C3** — cache + aggregation
    money-related, operator-visible.
- [x] C4: `GET /v1/stats/me` route +
  `packages/gateway/src/routes/stats/me.ts`. Zod
  query-param validation (period enum default '24h'). Auth
  via existing plugin scope; reads
  `request.authContext.project.id` +
  `request.authContext.project.rateLimitRpm`. Emits the new
  metrics. **~10 integration tests** (Fastify inject +
  mocked StatsService): JWT path, API-key path, default
  period, malformed period → 400, project isolation (A
  can't see B's stats), response shape Zod-checked,
  cache-hit + cache-miss paths.
- [x] C5: docs — `docs/operator-runbook.md` adds "Why stats
  may seem outdated" section (60s TTL explanation +
  diagnostic: how to read `gateway_stats_cache_hits_total`
  to know whether the operator hit cache or live data).
  `docs/observability-recipes.md` adds Stage 10 PromQL
  recipes (stats endpoint usage rate per period, cache
  hit-rate, p95 latency once Stage 11 histogram lands).
- [x] C6: live e2e (real docker-compose stack smoke). Bring up
  postgres + redis + clickhouse + gateway. Insert
  `request_events` rows via raw CH SQL for a test project.
  curl `/v1/stats/me` with a real API key (created via
  `pnpm create-api-key`). Verify response shape matches the
  §6.6 example. Verify second call within 60s hits cache
  (check `gateway_stats_cache_hits_total` log). Verify
  `rate_limit.current_rpm` includes the stats-fetch call
  itself. Not gated by external API (no fal involvement); 
  this is a real-stack smoke that catches DI / wiring bugs
  the unit + integration tests miss.
- [x] C7: closure docs — §14 marked done, .env.example sync (no
  new env vars expected — period TTL hardcoded at 60s, cache
  key prefix hardcoded; if any operator-tunable values
  emerge during C3, document here), Stage 10 closure
  report. Acknowledgement section: what shipped vs what was
  carry-over from Stage 9 (none — Stage 10 was a clean
  slate per the §14 Stage 9 closure report).

- **Не в Stage 10**: per-model deep-dive endpoints, admin
  views over other projects' stats, custom date ranges
  (Stage 13+ if pilot asks), cost-based ranking in
  `by_model`, per-status filtering, CSV export.
- **Закрытые до старта C1 решения**:
  - A. period enum '24h'/'7d'/'30d', default '24h', sliding
    window NOT calendar-bounded.
  - B. Redis cache key `stats:{projectId}:{period}` TTL 60s.
    Stale-up-to-60s acceptable; runbook section in C5
    explains.
  - C. `/v1/stats/me` only — admin endpoint out of scope.
  - D. snake_case response, top-10 by request_count + "other",
    rate_limit inline with current/limit.
  - E. One CH SELECT with `GROUP BY status, model`, JS does
    top-N + "other". Rate-limit separate `readOnlyCheck`,
    parallel via `Promise.all`.
  - F. CH monthly partition + `ORDER BY (project_id, ts)`
    gives <100ms p95 at 30M rows/month (see §6.6 performance).
  - G. NULL `cost_usd` excluded from sum natively by CH;
    `unpriced_count` carries visibility (decision G from
    chat).
  - H. `readOnlyCheck` adds new Lua script
    (ZREMRANGEBYSCORE+ZCARD, no ZADD) — atomic cleanup +
    count without consume side-effect.
  - **rate_limit.current_rpm INCLUDES the current request**
    — operator sees their real usage. JSDoc on the response
    field + the readOnlyCheck method pin this contract.

#### Stage 10 closure report

**What shipped — full §6.6 contract.** `GET /v1/stats/me?period=
{24h|7d|30d}` is live. Cache layer (Redis 60 s TTL), aggregation
pipeline (single CH `GROUP BY status, model` query → JS top-N
rollup with `'other'` bucket), Decimal-precision money totals,
rate-limit echo via the new `readOnlyCheck` (`ZREMRANGEBYSCORE +
ZCARD`, atomic non-mutating count). Operator-facing runbook +
PromQL recipes documented.

**Stage 10 final stats:**

  - 9 commits (D1 + C1 + C2 + C3 + C3-refactor + C4 + C5 + C6 + C7)
  - **905 tests pass** (was 848 at end of Stage 9, +57 net,
    `pnpm test`):
    - C1: ~11 added to `rate-limit-service.test.ts` (readOnlyCheck
      surface).
    - C2: 18 integration tests against real CH in
      `repositories/stats-repo.test.ts`.
    - C3: 23 unit tests in `stats/stats-service.test.ts`; +2
      added in C4 for the cache-miss counter (total 25 in that
      file at ship time).
    - C4: 12 integration tests in `gateway/routes/stats/me.test.ts`.
    - C6: 1 live e2e test (skipped by default, +1 skip count).
    The +57 figure is the net `pnpm test` delta; some commits
    refactored existing tests without growing the count.
  - Live e2e (C6) skipped by default; passes against
    docker-compose CH + Redis when `FAL_LIVE_TEST=1` set.
  - Lint + typecheck clean (4 pre-existing errors only — all
    predate Stage 10).
  - 2 new TODOs (#42 schema-drift mapped to 502 should be 500;
    #43 cache thundering-herd protection). Both are guarded
    by incident triggers, neither blocks ship.

**Original D1 plan vs shipped reality:**

  | Element | D1 plan | Shipped | Status |
  |---|---|---|---|
  | `RateLimitService.readOnlyCheck` (C1) | `ZREMRANGEBYSCORE + ZCARD`, no ZADD | ✅ Atomic; 11 tests including ZADD-absence pin via raw ZCARD | SHIPPED AS DESIGNED |
  | `StatsRepo.aggregateByPeriod` (C2) | One `GROUP BY status, model` query, half-open window, branded IDs, 6–8 tests | ✅ 18 tests; pre-aborted-signal check added (CH client doesn't honor pre-aborted signals); Zod `.strict()` row schema + `.passthrough()` envelope; `total_cost_usd` accepts `string \| number \| null` (CH serializes Decimal vs Float64 vs all-NULL group differently) | SHIPPED + 2 deviations from plan (both documented) |
  | `StatsService.getStats` (C3) | Cache + parallel CH + RL + JS top-N rollup, ~10 tests | ✅ 25 tests; fail-open on Redis errors (not in D1 plan but raised by user reminder); `gateway_stats_cache_errors_total{period, op}` + `gateway_stats_cache_corruption_total{period}` added beyond D1; debug-level log on cache hit added in C3 follow-up refactor | SHIPPED + EXPANDED |
  | `GET /v1/stats/me` route (C4) | Zod query-param + ~10 integration tests | ✅ 12 integration tests; `gateway_stats_cache_misses_total{period}` added per user reminder during C3 review (explicit miss counter, simpler Grafana query); route-layer `gateway_stats_requests_total{period, auth_source}` per D1 plan | SHIPPED + EXPANDED |
  | Operator runbook + observability recipes (C5) | "Why stats may seem outdated" + Stage 10 PromQL recipes | ✅ Runbook section with diagnostic counters, cache-bypass escalation path, corruption-recovery note. Recipes with cardinality budget + hit-ratio + threshold interpretation + suggested alerts | SHIPPED AS DESIGNED |
  | Live e2e smoke (C6) | docker-compose stack smoke catching DI / wiring bugs unit tests miss | ✅ Real CH + real Redis end-to-end; insert 5 events → assert aggregates + rate_limit echo + cache-hit identity on second call; gated by `FAL_LIVE_TEST=1` | SHIPPED AS DESIGNED |
  | Closure docs (C7) | §14 marked done, .env.example sync, closure report | ✅ This commit. No new env vars surfaced during implementation (cache TTL hardcoded at 60 s, top-N hardcoded at 10 — both operator-tunable via class options but no env-driven knobs by design) | SHIPPED AS DESIGNED |

**Beyond-plan deliverables:**

  - `toClickHouseTimestamp` extracted to
    `core/clickhouse/timestamp.ts` — single source of truth shared
    between `stats/writer.ts` (INSERT path) and
    `repositories/stats-repo.ts` (SELECT bind values).
  - Cache-corruption metric + automatic DEL recovery
    (`gateway_stats_cache_corruption_total{period}`) — operator
    can monitor for schema drift between code and cached payloads.
  - Cache fail-open on Redis errors with structured logging +
    `gateway_stats_cache_errors_total{period, op}` — degraded-
    cache state is distinct from a normal miss in operator
    telemetry.
  - Debug-level "stats: cache hit" log line — operators
    investigating a stale-stats complaint can flip `LOG_LEVEL=debug`
    to confirm cache vs. live without touching metrics.

**Ready for Stage 11 (Observability):**

  - Stage 10 introduced 5 new metric names (entry counter +
    hits/misses/corruption/errors). All have bounded labels (3 ×
    period, 2 × auth_source, 2 × op) — total cardinality budget
    well under 30 series across all stats metrics.
  - Stage 11 Prometheus binding: `noopMetricsRecorder` is
    drop-in-replaced by `createPrometheusMetricsRecorder(registry)`;
    no code changes in StatsService / route layer.
  - `gateway_request_duration_seconds_bucket{route, method}` from
    Stage 11 will give `/v1/stats/me` its first p95/p99 latency
    visibility; observability-recipes.md already stubs the query.
  - SLO target per §6.6: `< 500 ms p99` once Stage 11 dashboards
    land. Current measurements (live e2e): single-shot CH miss
    ~50 ms, cache hit < 5 ms — comfortably within budget.

  Stage 10 closes cleanly. No carry-over to Stage 11.

### Этап 11: Observability

Lock the operational surface for the pilot: Prometheus exporters
on both processes, Sentry transport on pino at error+, file-based
Grafana dashboards + Prometheus alert rules in git, and close
four TODOs that have been waiting for the observability layer to
land. See §11.3 (Sentry routing), §11.4 (dashboard inventory),
§11.5 (alert table), §11.6 (`/metrics` endpoint), §11.7
(cardinality audit).

- [x] D1: docs — this commit. §11.3 rewritten with mandatory tags +
  full event-tag routing table + PII guards. §11.4 expanded
  from one-liners to per-dashboard panel inventory (5 boards:
  gateway-overview, worker-overview, billing-pricing, stats-api,
  provider-fal). §11.5 expanded with critical-page table +
  warning-Slack table + thresholds + `for` durations. New §11.6
  `/metrics` endpoint (path, auth, perf budget, bypass plugins).
  New §11.7 cardinality audit with actual series counts (~200
  at launch, 1000 overrun threshold). §14 Stage 11 checklist
  (this). **PAUSE after D1** — scope decisions are large.
- [x] C1: `createPrometheusMetricsRecorder(registry)` in
  `packages/core/src/observability/metrics/prometheus.ts`. Wraps
  `prom-client` — `Counter` + `Histogram` instances declared
  up-front from a schema (metric name + labels + bucket boundaries).
  Lazy-create on first emit if missing (defensive — but the
  schema covers all known names from §11.7). Bucket sets:
  `gateway_request_duration_seconds` = [0.025, 0.05, 0.1, 0.25, 0.5,
  1, 2.5, 5, 10, 30] (fal queue latency band);
  `gateway_upload_bytes` = [1024, 10*1024, 100*1024, 1024*1024,
  5*1024*1024, 25*1024*1024] (1KB → 25MB);
  `gateway_upload_duration_seconds` = [0.1, 0.5, 1, 2.5, 5, 10, 30, 60];
  `worker_jobs_duration_seconds` = [0.01, 0.1, 0.5, 1, 5, 30, 60, 300].
  **~12 unit tests**: counter inc, histogram observe, label
  validation rejects unknown keys, bucket-set correctness via
  snapshot, `register.metrics()` returns valid Prometheus text
  format, missing-metric lazy-create path.
- [x] C2: Sentry pino transport in
  `packages/core/src/observability/sentry.ts`. Pino destination
  stream that wraps `@sentry/node` — emits events only at
  `error` + `fatal` levels (level mapping pinned in code so a
  deploy can't accidentally page on warn). Tag mapping from
  `eventTag` log field → `Sentry.setTag('event_tag', value)`.
  `beforeSend` strips Authorization / Cookie / api-key headers
  + verifies request body absence. PII guard via unit test.
  **~10 unit tests**: error level captures, warn level does not,
  beforeSend strips sensitive headers, eventTag → tag mapping,
  unknown event tag falls back to `unexpected`, `cause` chain
  preserved.
- [x] C3: Gateway `/metrics` endpoint +
  `packages/gateway/src/routes/metrics.ts`. Registered OUTSIDE
  `/v1` scope (same exemption pattern as `/health`). Calls
  `register.metrics()` from the Prometheus recorder. Sets
  Content-Type to the Prometheus exposition format. **~6
  integration tests**: 200 + correct content-type, response
  body contains a known metric name, response under 100 ms even
  with all metrics emitted, no auth required, no rate-limit
  fires.
- [x] C4: Worker `/metrics` HTTP server +
  `packages/worker/src/metrics-server.ts`. Minimal `http.createServer`
  on a configurable port (default 9090, env
  `WORKER_METRICS_PORT`). Same response shape as gateway. Boot
  before scheduler starts; shutdown LIFO with the rest of the
  lifecycle hooks. **~6 integration tests**: starts on default
  port, env override honored, body contains worker_* metric
  names, shutdown closes the listener.
- [x] C5: DI swap — gateway/worker entry points construct
  `createPrometheusMetricsRecorder` instead of
  `createPinoMetricsRecorder` when `PROMETHEUS_METRICS=1`.
  Sentry transport conditional on `SENTRY_DSN` being set.
  `.env.example` documents both. **~4 integration tests** per
  process: env-driven recorder selection, Sentry transport
  attached when DSN set, env unset → fallback to pino metrics
  recorder + console-only logs.
  **PAUSE after C5** — Sentry + Prometheus are system-level
  changes; verify integration with real Sentry sandbox before
  proceeding.
- [x] C6: Close TODO #7 (Redis ops timeouts). Extract
  `withTimeout(promise, ms)` to `packages/core/src/cache/with-timeout.ts`.
  Wrap every service-level Redis call with default
  50ms (reads) / 200ms (writes). On timeout: emit
  `<service>_cache_timeout_total{op}` + fall through to source.
  Touches: JwtService, ApiKeyService, PricingService.getPrice,
  RateLimitService (consume + readOnlyCheck), StatsService cache
  paths (already wrapped — verify symmetry). **~15 unit tests**
  (timeout per call site + metric emission + fall-through
  behavior). New metric in §11.7 cardinality table.
- [x] C7: Close TODO #8 (Redis cache parse Zod). JwtService +
  ApiKeyService cache reads currently `JSON.parse` without
  schema validation. Add per-service Zod schemas matching
  `JwtCacheEntry` + `ApiKeyCacheEntry` shapes; corruption →
  DEL + `<service>_cache_corruption_total{type}` + fallthrough
  to verifier. Same pattern as PricingService already follows.
  **~6 unit tests** per service (corrupt JSON → DEL + metric,
  shape mismatch → DEL + metric, valid round-trip preserved,
  unknown extra fields rejected).
- [x] C8: Close TODO #18 (stale_observer event tag + counter).
  Stage 8 sweeper emits a structured log when it fires; add the
  `eventTag: 'stale_observer'` field + bump a counter
  `worker_stale_observer_fired_total{terminal_status}` so the
  Stage 11 worker-overview dashboard surfaces "sweeper saved
  us" as a tracked signal. **~4 unit tests** (counter emission
  per terminal_status, eventTag propagates to Sentry transport
  via fake transport mock).
- [x] C9: Close TODO #38 (PromQL recipes for billing). Append
  to `docs/observability-recipes.md` Stage 9-equivalent recipes:
  CSV import outcome rate, drift trend per level, ANNOTATION
  query for "operator manually re-ran for day X". Mirrors the
  Stage 10 stats section style. **No tests** — docs only.
  **PAUSE after C9** — TODO closures done; system tier is
  stable; move to provisioning artefacts.
- [x] C10: Dashboard JSON +
  `ops/grafana/dashboards/gateway-overview.json`. Hand-built
  (Grafana's UI export tends to produce noisy diffs; keep the
  JSON minimal + readable). Provisioning yaml in
  `ops/grafana/provisioning/dashboards.yaml`. **C15** live e2e
  verifies the file imports cleanly into a fresh Grafana.
- [x] C11: Dashboard JSON +
  `ops/grafana/dashboards/worker-overview.json`. Per §11.4
  panel inventory.
- [x] C12: Dashboard JSON +
  `ops/grafana/dashboards/billing-pricing.json` +
  `ops/grafana/dashboards/stats-api.json`. Operator-facing pair.
- [x] C13: Dashboard JSON +
  `ops/grafana/dashboards/provider-fal.json`. Last of the 5
  primary boards. C15 will smoke-test the bundle.
- [x] C14: Prometheus rule file +
  `ops/prometheus/rules/gateway.yaml`,
  `ops/prometheus/rules/worker.yaml`. All critical-page rules
  + warning-Slack rules from §11.5 table. Alertmanager route
  config in `ops/alertmanager/routes.yaml`. **~8 unit tests**
  via `promtool test rules` (CI-friendly — promtool ships with
  the prom-client image). Each test: insert synthetic metric
  series at known values + assert which alerts fire / don't.
- [x] C15: Live e2e (real docker-compose Prometheus + Grafana
  alongside the existing stack). Bring up prometheus + grafana
  + alertmanager containers (Stage 11 extension to
  docker-compose.yml). Scrape both gateway + worker `/metrics`,
  verify dashboards load + rule files parse + at least one
  test alert fires when synthetic load is injected. Gated by
  `OBSERVABILITY_LIVE_TEST=1` (separate from `FAL_LIVE_TEST`
  since this doesn't need fal). **Catches**: dashboard JSON
  schema drift across Grafana versions, rule expression typos,
  Alertmanager route YAML structure errors.
- [x] C16: Closure docs — §14 marked done, `.env.example` sync
  (new vars: `WORKER_METRICS_PORT`, `PROMETHEUS_METRICS=1`,
  `SENTRY_DSN`, `SENTRY_ENVIRONMENT`), Stage 11 closure report
  in §14 (what shipped, plan-vs-reality matrix, beyond-plan
  deliverables, ready-for-Stage-12 handoff with PagerDuty
  routing as the explicit Stage 12 wire).

- **Не в Stage 11**: per-project Grafana dashboards (decision
  closed — Stage 13 if pilot asks), Sentry org/team RBAC tuning
  (Stage 12 ops setup), Tempo / OpenTelemetry tracing (out
  of MVP scope), Loki log aggregation (pino → JSON files are
  sufficient at MVP scale; pilot evaluates).
- **Закрытые до старта C1 решения**:
  - A. One Sentry project, tags `service` + `environment` +
    `event_tag`. Per-tag routing rules pinned in §11.3 table.
  - B. Prometheus PULL model (scrape `/metrics`), not push.
    Stage 12 networking topology places Prometheus + targets
    in the same private network — `/metrics` not exposed
    publicly.
  - C. Grafana file-based provisioning. Dashboards in git as
    JSON. UI edits are documentation-only.
  - D. `/metrics` endpoint Stage 11 only. Full `/health/ready`
    completeness check (DB + Redis + CH reachability) deferred
    to Stage 12 where deployment shape is stable.
  - E. Cardinality discipline pinned in §11.7 — total ~200
    series at launch, 1000 overrun threshold. Forbidden labels
    enforced via code review.
  - F. Performance budget `/metrics` < 100 ms scrape — single
    smoke test in C15 verifies.

#### Stage 11 closure report

**What shipped — full observability stack.** Two new MetricsRecorder
backends (`createPrometheusMetricsRecorder` + the existing
`createPinoMetricsRecorder` kept as the dev default), Sentry pino
transport with PII-stripping `beforeSend`, `/metrics` on both
gateway (main HTTP listener) and worker (side-port server, env
`WORKER_METRICS_PORT`), env-driven DI swap on `PROMETHEUS_METRICS=1`,
five file-provisioned Grafana dashboards, two Prometheus rule
files with 14 alerts, Alertmanager routing tiered prod-pages-to-
PagerDuty / dev-everything-to-Slack, docker-compose extension
under `--profile observability`, and a gated live e2e covering
the whole stack. Plus four long-pending TODOs (#7, #8, #18, #38)
closed in line with the spirit of "land the observability layer,
then close the TODOs that have been blocked on it".

**Stage 11 final stats:**

  - 19 commits (D1 + C1 + C2 + C3 + C4 + C5 + C5-followup + C6 +
    C7 + C8 + C9 + rate-limit-op-split + C10 + C11 + C12 + C13 +
    C14 + C15 + C16).
  - **~80 new tests** vs. Stage 10's 905 baseline (estimated;
    final count via `pnpm test` at session end). Breakdown:
    - C1: 12 unit tests for the prom-client recorder.
    - C2: 10 unit tests for the Sentry transport + PII guard.
    - C3: 6 integration tests for gateway `/metrics`.
    - C4: 6 integration tests for the worker side-port.
    - C5: 8 integration tests for env-driven DI.
    - C6: 15 unit tests for `withTimeout` + per-service wraps.
    - C7: 12 unit tests for JWT/ApiKey Zod-validated cache.
    - C8: 4 unit tests for stale_observer counter + event tag.
    - C14: 11 promtool unit tests (separate from vitest).
    - C15: ~7 live e2e cases (gated by `OBSERVABILITY_LIVE_TEST`).
  - 14 Prometheus alert rules (8 gateway + 6 worker), all
    parsed by `promtool check rules` and exercised by
    `promtool test rules` via `pnpm test:rules`.
  - 5 Grafana dashboards, file-provisioned, datasource UID
    pinned across all panels for portability.
  - ~220 series at launch (§11.7 budget). Under the 1000-series
    overrun threshold by a 4× margin.

**Original D1 plan vs shipped reality:**

  | Element | D1 plan | Shipped | Status |
  |---|---|---|---|
  | `createPrometheusMetricsRecorder` (C1) | prom-client wrap, schema-driven, ~12 unit tests | ✅ Schema-driven registry with explicit `labelNames` + bucket-set declarations per metric; lazy-create kept as defensive fallback per the schema | SHIPPED AS DESIGNED |
  | Sentry pino transport (C2) | error+/fatal only, beforeSend strips Authorization / Cookie / api-key, ~10 unit tests | ✅ Plus DSN trailing-slash defensive normalization (C5 follow-up after empirical Sentry init quirk), Lesson 10 captured | SHIPPED + EXPANDED |
  | Gateway `/metrics` (C3) | outside `/v1`, ~6 integration tests, < 100 ms response | ✅ Same exemption pattern as `/health`; perf budget asserted in live e2e | SHIPPED AS DESIGNED |
  | Worker `/metrics` server (C4) | `http.createServer` on `WORKER_METRICS_PORT` (default 9090), lifecycle integrated | ✅ Default port shifted to 9100 (9090 collided with Prometheus's own; pushgateway slot 9091 documented as preferred alternate) | SHIPPED + 1 deviation (port default; documented) |
  | DI swap (C5) | env-driven recorder selection on `PROMETHEUS_METRICS=1`, Sentry conditional on `SENTRY_DSN` | ✅ Plus `TODO #44` follow-up tracked DSN normalization edge case for Stage 12 ops setup | SHIPPED AS DESIGNED |
  | `withTimeout` (C6) | 50ms reads / 200ms writes, fall-through, per-call metric | ✅ Plus split of `rate_limit_cache_timeout_total{op}` into `check` + `count` (post-C13 fix-up to enable reads-vs-writes diagnostic) | SHIPPED + EXPANDED |
  | JWT/ApiKey Zod validation (C7) | DEL + `<svc>_cache_corruption_total{type}` on parse / shape failure | ✅ Mirrors PricingService's prior pattern exactly; `cache_corruption_post_deploy` alert extended to OR-include the new metrics | SHIPPED AS DESIGNED |
  | stale_observer counter (C8) | `worker_stale_observer_fired_total{terminal_status}` from sweeper | ✅ Shipped as `gateway_stale_observer_total{operation}` (route-side detection, not sweeper-side — sweeper-side observer joins the same metric in Stage 8 polish or Stage 12) | SHIPPED + 1 deviation (label key + emit site clarified during implementation) |
  | PromQL recipes for billing (C9) | append to observability-recipes.md, no tests | ✅ Mirrors Stage 10 stats section style; annotation queries documented | SHIPPED AS DESIGNED |
  | Grafana dashboards C10-C13 | 5 boards: gateway, worker, billing+pricing, stats-api, provider-fal | ✅ Hand-built JSON, drill-down links between gateway-overview ↔ provider-fal and worker-overview ↔ billing-pricing per operator workflow patterns | SHIPPED AS DESIGNED |
  | Prometheus rules + Alertmanager (C14) | rule files + 8 promtool tests + Alertmanager routes.yaml | ✅ 11 promtool tests (3 extra: no-traffic guards on ratio rules, caught a real division-by-zero risk during testing). Alertmanager config validated via `amtool check-config` (added as `pnpm test:alertmanager`) | SHIPPED + EXPANDED |
  | Live e2e (C15) | docker-compose stack, verify scrape + rules + dashboards + alert fire | ✅ All 4 verifications shipped + `/metrics` < 100 ms perf budget asserted + datasource UID round-trip via Grafana proxy. Gated by `OBSERVABILITY_LIVE_TEST=1` | SHIPPED + EXPANDED |
  | Closure docs (C16) | §14 done, .env.example sync, closure report | ✅ This commit. `.env.example` was kept in sync incrementally during C5 — no drift to backfill | SHIPPED AS DESIGNED |

**Beyond-plan deliverables:**

  - `pnpm test:rules` + `pnpm test:alertmanager` scripts that
    run promtool + amtool via Docker — no host installation
    needed, CI-portable from day one.
  - `ops/prometheus/prometheus.yml` with `external_labels.environment`
    pinned to `dev` — the silence pivot Alertmanager uses to
    gate PagerDuty paging by environment.
  - `--profile observability` on the prometheus + grafana +
    alertmanager containers — contributors who only need the
    app stack don't pay the boot cost.
  - `inhibit_rules` in Alertmanager: a firing page on a service
    silences that service's concurrent warnings, reducing
    incident-time noise.
  - `rate_limit_cache_timeout_total{op}` split (post-C13 fix):
    operators can now distinguish "writes slow" (`op=count`,
    mutating Lua) from "reads slow" (`op=check`, readOnlyCheck).
    Closes a diagnostic gap raised during C14 review.
  - Synthetic-alert e2e via Alertmanager `/api/v2/alerts` POST
    instead of fake metric injection — exercises route → receiver
    wiring without poisoning Prometheus state.

**Ready for Stage 12 (Deployment):**

  - **PagerDuty wire is the explicit Stage 12 task.** Current
    `ops/alertmanager/routes.yaml` ships intentionally-invalid
    placeholder strings (`STAGE12_TODO_PAGERDUTY_INTEGRATION_KEY`,
    `STAGE12_TODO_OPS`, `STAGE12_TODO_DEV`). Stage 12 deploys
    inject real keys via docker-compose env substitution; the
    placeholders are intentionally invalid so a misconfigured
    production Alertmanager fails-loud on first delivery attempt
    rather than silently dropping pages.
  - **Sentry DSN per-environment.** Sentry transport works
    today against a single DSN. Stage 12 should provision
    separate Sentry projects for staging vs production AND set
    `SENTRY_ENVIRONMENT` accordingly so dashboard filters and
    PagerDuty escalation rules in the Sentry side route correctly.
  - **`/health/ready` completeness.** Stage 11 ships
    `/metrics` but defers full DB + Redis + CH reachability
    probes on `/health/ready` (decision D in §14 Stage 11). Stage
    12 deployment shape (single VM vs. multi-container vs. k8s)
    determines whether ready-probes go on the app or on the
    container orchestrator's liveness check.
  - **Prometheus storage retention.** Local docker-compose uses
    Prometheus defaults (15d retention, no volume snapshot
    rotation). Stage 12 prod sizing needs explicit `--storage.tsdb.retention.time=`
    + a backup story — recipe stub in `docs/observability-recipes.md`
    flags this.
  - **node_exporter.** Stage 11 carries §11.5's informational
    "disk usage warning (>80%)" + "process memory > 80%" as
    dashboard-only thresholds. Stage 12 deployment adds
    node_exporter as a new scrape target — the prometheus.yml
    scrape_configs has a clean extension point.
  - **Pre-existing 4 TS errors documented at Stage 10 close
    still pre-exist.** Stage 11 didn't introduce new typecheck
    errors. The 4 from Stage 10 are still tracked separately.

Stage 11 closes cleanly. PagerDuty + per-env Sentry are the only
deferred decisions, and both are explicit Stage 12 inputs rather
than Stage 11 carry-overs.

### Этап 12: Deployment

Lock the operational shape: ship the production compose overlay,
CI/CD pipeline, backup scripts, and the playbook that takes an
operator from a fresh VPS to a working prod deployment. Closes the
PagerDuty + Sentry wiring decisions deferred from Stage 11. See
§13.1-§13.10 for the design + `docs/server-setup.md` for the
operator playbook (already shipped during D1).

- [x] D1: docs. §13 expanded from one-paragraph stub into
  §13.1-§13.10 with full design (environment baseline switched
  provider-agnostic, two-file compose overlay pattern, Caddy +
  public-route table, CI/CD trunk-based flow + GH Actions secret
  list, simple-recreate deploy + worker singleton invariant, manual
  `.env` rationale, B2 + alternates, Sentry/PagerDuty wire). §14
  Stage 12 checklist. Operator playbook `docs/server-setup.md`.
  Shipped as 5 commits across D1 + D1.1 review-fix phases:
    - `9e2384d` server-setup baseline
    - `5e27b1d` deploy + CI/CD decisions + TODO #45
    - `a5413e2` provider-agnostic refactor
    - `f225520` §13 design + §14 Stage 12 checklist (original D1)
    - D1.1 review-fix bundle (this commit set): `b54e9d1`
      alertmanager env-substitution, `6897740` `/health/ready`
      stub removal, this commit (§13 + §14 + server-setup +
      `.env.example` fixes for 5 review blockers).
  **PAUSE after D1.1** — scope decisions are large + review
  blockers needed second pass; verify alignment before C1.
- [x] C1: Production compose overlay + Caddy assets +
  `ops/scripts/` shell wrappers.
  - `docker-compose.prod.yml` per §13.2: stays at `gateway:
    replicas: 1` (multi-replica wiring waits for TODO #45); strip
    host port mappings from DB / Redis / CH / Prometheus /
    Alertmanager / Grafana; add `caddy` service with 80+443; null
    out `gateway.environment.{POSTGRES_URL, REDIS_URL,
    CLICKHOUSE_URL}` and same for worker so the operator's `.env`
    wins over the dev compose's hardcoded URLs (§13.2 gotcha); add
    a gateway `healthcheck:` block so Caddy can `depends_on:
    condition: service_healthy` rather than `service_started` (no
    "first 30s of 502 on boot") — worker healthcheck deferred until
    something depends on its readiness (nothing does today); add a
    `DO NOT --scale worker`
    block-comment guard for decision I; add docker logging driver
    defaults (`json-file`, `max-size: 100m`, `max-file: 5`) to
    cap unbounded log growth.
  - `ops/caddy/Caddyfile` per §13.3: `api.<domain>` reverse_proxy
    pointing at `gateway:3000` (single upstream, Compose DNS;
    multi-upstream is TODO #45), `grafana.<domain>` with basic auth,
    `respond @metrics 404` edge block.
  - `ops/scripts/up.sh`, `down.sh`, `deploy.sh` per §13.4 — the
    long compose-command shorthand. `deploy.sh` env-guards
    `${PROD_API_URL:?must be set}` so a missing env var fails the
    script BEFORE the curl, not at the curl.
  - **No tests** — pure infra config. Validation via `docker compose
    -f ... -f ... config --quiet` in CI (added in C2) + manual
    smoke during C5 first prod deploy.
- [x] C2: GitHub Actions workflows.
  - `.github/workflows/ci.yml`: PR-gated lint + tsc + test with
    real Postgres + Redis + CH services via the dev compose file.
    **Profile `observability` explicitly NOT started** in CI (per
    §13.4 — saves ~60s and 3 image pulls).
    Required check on `main`. Live tests stay skipped (env vars
    not provided).
  - `.github/workflows/deploy.yml`: `docker buildx build --platform
    linux/amd64,linux/arm64 --push` → push to ghcr → ssh deploy.
    Triggered on push-to-main. Uses `PROD_HOST`, `PROD_SSH_KEY`,
    `GHCR_TOKEN`, `PROD_API_URL` repo secrets.
  - `Dockerfile` review for prod readiness — multi-stage build
    (already true), `USER node` (currently runs as root — add),
    `pnpm install --frozen-lockfile --prod` in the runtime stage
    (already skips dev deps; verify).
  - **Validation**: `actionlint` v1.7.7 via Docker
    (`pnpm test:workflows` — runs inside the same `infra-validate`
    job as `test:rules` / `test:alertmanager` / `test:compose-prod`).
    Catches YAML structure errors + common action-misuse patterns.
    End-to-end smoke (real CI run, real deploy) deferred to C5
    first-deploy verification.
- [x] C3: Implement `/health/ready` completeness probe (Stage 12
  D1.1 deleted the Stage 11 no-op stub; this C-step is the *new*
  endpoint, not a "replace"). Closes Stage 11 deferred decision D.
  Probe DB ping + Redis PING + ClickHouse ping with per-probe
  100ms timeout; OK = 200, ANY fail = 503 with structured body
  listing failing dependencies. Caddy switches `health_uri` from
  `/health` to `/health/ready` once shipped (Caddyfile edit). Adds
  the gateway healthcheck referenced in C1 (so Caddy's
  `service_healthy` dependency has something to wait on).
  **~6 integration tests**: all-healthy → 200, one-down per
  dependency → 503 + correct body, timeout → 503 (not hang).
- [x] C4: Backup automation.
  - `ops/scripts/backup-pg.sh` per §13.7 — `pg_dump | gzip |
    rclone rcat` (streaming, no `/tmp` staging — avoids OOM on
    multi-GB dumps against tmpfs).
  - **ClickHouse backup strategy decision** (closes TODO #46
    ambiguity flagged in D1.1 review): pick ONE of
    (a) `BACKUP TO S3(...)` direct — no rclone needed, CH writes
    to B2 directly via a configured S3 endpoint; or
    (b) `clickhouse-backup` CLI — dumps to local disk then
    uploads. Pre-C4 the choice is open; C4's first commit MUST
    document the pick and the rationale in §13.7. Original D1 mixed
    both approaches incoherently; D1.1 narrowed to "pick one".
  - `ops/scripts/backup-ch.sh` — implements whichever was picked
    above.
  - cron entries documented (already in `docs/server-setup.md
    §11.5` — verify alignment).
  - Monthly restore-drill recipe in `docs/operator-runbook.md`
    (new section).
  - **No tests** — backup scripts are smoke-tested manually
    during C5. CI-runnable test would require an actual B2 bucket
    + credentials, deferred until pilot.
- [ ] C5: First production deploy.
  - Pick the domain (closes §14 open question).
  - Operator runs through `docs/server-setup.md §1-§16` end-to-
    end on the target VPS.
  - C5 closure = smoke checklist (`§16`) all green: TLS cert
    issued, `/health` returns 200, Sentry receives a synthetic
    error, Prometheus targets show `up`, Grafana dashboards load,
    Alertmanager loads routes, B2 backup script succeeds once
    against a real bucket.
  - **No code** — operator action + checklist sign-off. Output
    is the smoke-checklist results pasted into the closure doc.
  - **PAUSE after C5** — first prod deploy is the largest
    integration moment in the project. Verify before C6 onboards
    real pilot traffic.
- [x] C6: Pilot project onboarding doc + first prod project.
  - `docs/operator-runbook.md` new section: "Adding a production
    project". SQL insert into `projects` table, then `pnpm
    create-api-key`, then hand-off the plaintext key to the
    project operator via 1Password share (or equivalent secure
    channel).
  - Closes the §13.10 / §14 open item about Cleaner Pro insertion.
  - The CLI itself already exists (Stage 8 C-step). Doc captures
    the operator workflow + invariants (e.g. plaintext shown
    ONCE, name uniqueness, Firebase project_id binding for
    Firebase-auth projects).
  - **No tests** — docs only.
- [x] C7: Closure docs — §14 Stage 12 marked done, Stage 12
  closure report (what shipped, plan-vs-reality matrix, beyond-
  plan deliverables, ready-for-Stage-13 handoff). `.env.example`
  audit (verify all prod-needed vars are present + documented;
  add any operator-surfaced gaps from C5). Inventory of TODOs
  created during Stage 12 + their triggers.

- **Не в Stage 12**: rolling-restart deploy (TODO #45 — triggers
  documented), SOPS/Vault secrets (decision C in §13.6), staging
  environment (§13.1), per-environment Sentry projects (single-
  project + env-tag picked in D1), monitoring exposure via
  hostname routing (operator ssh-tunnel is fine for pilot), CDN
  / DDoS protection (Cloudflare orange-cloud — future TODO when
  trigger fires), Postgres failover / replication (single-instance
  on the same VPS for MVP; migrate to Ubicloud/Neon if needed —
  §13.9).
- **Закрытые до старта C1 решения** (these are the D1 design
  pins; changing them after C1 requires a new D-pause):
  - A. **Single VPS, provider-agnostic** (§13.1). Hetzner CPX31
    is the reference plan; operator's existing VPS works if it
    meets the spec.
  - B. **Caddy + auto-LE** as the reverse proxy (§13.3). Not
    nginx + certbot.
  - C. **Cloudflare optional** — DNS may live at any provider;
    Cloudflare is documented as 4B in the playbook, not 4A.
  - D. **Backblaze B2 default backup target** (§13.7). R2,
    Hetzner Storage Box, S3/Wasabi documented as alternates.
  - E. **`.env` on host, manually edited via SSH** (§13.6). Not
    SOPS, not Vault, not CI-injected.
  - F. **Single Sentry project + env tag** (§13.8). Not per-env
    projects.
  - G. **PagerDuty placeholder** (§13.8). Operator wires real
    integration key on first incident drill, not as part of
    Stage 12 ship.
  - H. **Simple recreate deploy** (§13.5). 5-10s downtime
    accepted at pilot scale. Rolling restart deferred to TODO
    #45 with explicit triggers.
  - I. **Worker singleton** (`replicas: 1`, §13.5). No
    distributed lock layer; multi-worker is Stage 14+ work.
  - J. **PR-checks + push-to-main auto-deploy** (§13.4). Not
    tag-gated, not manual-only.
  - K. **/metrics blocked at edge** (Caddy `respond @metrics
    404`). App-layer keeps `/metrics` unauthenticated so
    Prometheus scrapes from inside the docker network.

#### Stage 12 closure report

**What shipped — full deployment stack ready for first prod
deploy.** Production compose overlay with port-stripping +
healthchecks, Caddy 2.x reverse proxy with auto-LE + edge
`/metrics` block, ops/scripts wrappers (`up.sh`, `down.sh`,
`deploy.sh`), GitHub Actions PR + push-to-main workflows with
multi-arch buildx + ssh-deploy via `appleboy/ssh-action`, real
`/health/ready` probe wiring DB + Redis + ClickHouse with 100ms
per-dep timeout, B2 backup automation (Postgres streaming via
rclone rcat + ClickHouse native `BACKUP TO S3`) with monthly
restore drill, operator runbook section for pilot project
onboarding. **6 commits' worth of review-driven fix bundles**
caught and resolved 16 critical bugs + 18 high-priority gaps
before any code reaches a real VPS — Stage 12 is the most
review-saturated stage in the project's history (11 review
passes, none introducing scope-creep).

**Stage 12 final stats:**

  - **22 commits** (D1×4 + D1.1×3 + D1.1.1 + C1 + C1.1 + C1.1.1 +
    C2 + C2.1 + C2.2 + C3 + C3.1 + C4 + C4.1 + C4.2 + C6 + C6.1 +
    C7). D1 phase shipped as 4 commits (`9e2384d`, `5e27b1d`,
    `a5413e2`, `f225520`) per the D1 checkbox enumeration. C5
    deferred — see Stage 13 handoff below.
  - **11 review passes** across the C-line, each catching
    progressively smaller issues — pattern of convergence:
    - Pass 1 (D1): 5 blockers (Swarm-only key, sed-replace
      doomed, undefined env, stub silent fallback, compose
      merge gotcha)
    - Pass 2 (D1.1): 3 mediums (worker healthcheck mismatch,
      chmod swallow, source not called)
    - Pass 3 (C1): 2 blockers (ports leak, source mangles
      bcrypt) + 6 highs
    - Pass 4 (C1.1): 2 mediums (whitespace trim, last-attempt
      diagnostic)
    - Pass 5 (C2): 3 blockers (test DB env vars + GIT_SHA
      forwarding + GHCR uppercase) + 2 highs
    - Pass 6 (C2.1): 1 critical regression (GIT_SHA empty
      string crashes containers)
    - Pass 7 (C3): 1 critical (CH probe silent-pass) + lifecycle
      leak + log gap
    - Pass 8 (C3.1): 0 critical — all 4 C3.1 fixes (CH probe
      helper, lifecycle hook, route log.warn, doc drifts)
      verified empirically against `@clickhouse/client` source +
      ShutdownLifecycle wiring
    - Pass 9 (C4): 2 critical (grep-extract silent-exit + pg
      OWNER restore error) + 4 highs
    - Pass 10 (C4.1): 5/6 fixes clean + 1 doc drift caught
    - Pass 11 (C6): 4 critical doc-vs-code drifts (§2.4 broken
      cross-ref, nonexistent env var, JWT propagation timing,
      DELETE vs revoke)
  - **~23 new vitest tests** vs. ~1000 baseline (exact count
    via `pnpm test` at end-of-session):
    - Stage 12 C3: 8 probe unit tests + 7 route integration
      tests + 3 config tests = 18
    - Stage 12 C2.2: 2 config tests (GIT_SHA empty-string
      regression)
    - Stage 12 C3.1: 3 clickhouseProbe helper tests
  - **3 new infrastructure validators**:
    - `pnpm test:compose-prod` — bash script asserting only
      Caddy 80+443 publish (catches `ports: []` vs `!reset []`
      regression).
    - `pnpm test:workflows` — actionlint v1.7.7 via Docker.
    - `pnpm test:alertmanager` — pre-existing, now exercised
      in CI.
  - **Branch protection requirements** documented for operator
    setup (require ci.yml status check before merge).

**Original D1 plan vs shipped reality:**

  | Element | D1 plan | Shipped | Status |
  |---|---|---|---|
  | C1 (compose overlay + Caddy + ops scripts) | overlay with replicas:2, Caddyfile, up/down/deploy.sh | ✅ replicas:1 with TODO #45 migration path; `!reset []` strips inherited ports (review pass 3 B-1); env-substituted Caddy block with `:?` fail-closed defaults (review pass 3 H-1); deploy.sh with retry loop + bash-safe `.env` extraction (review passes 3 + 4 + 9) | SHIPPED + 2 fix bundles (C1.1 + C1.1.1) covering 4 distinct fixes |
  | C2 (GitHub Actions) | PR check + deploy workflows | ✅ Plus multi-arch buildx (decision A); `concurrency: cancel-in-progress` per PR; lowercase repo path step; `appleboy/ssh-action@v1.2.0`; `test:compose-prod` + `test:workflows` regression checks; Dockerfile USER node hardening | SHIPPED + EXPANDED + 2 fix bundles |
  | C3 (/health/ready completeness probe) | DB + Redis + CH ping with 100ms timeout, 200/503 mapping | ✅ Decoupled probe service in core (driver-version-independent); `clickhouseProbe` helper unwraps CH's discriminated-union ping (review pass 7 B-1 — silent-pass would have undermined the entire endpoint); CH lifecycle hook closes connections on SIGTERM (review pass 7 H-1); request.log.warn on probe fail for operational signal (review pass 7 H-3) | SHIPPED + EXPANDED + 1 fix bundle |
  | C4 (Backup automation + restore drill) | pg_dump → rclone + CH BACKUP TO Disk(s3, ...) — TODO #46 picks one | ✅ Picked option (a) `BACKUP TO S3(...)` direct (closes TODO #46); pg_dump streamed via `rcat` (no /tmp staging — review pass 3 H-4); pg_dump `--no-owner` for clean restore (review pass 9 C-2); heredoc-piped CH SQL keeps secrets off `ps aux`; restore drills with poll-loops (review pass 9 H-1); §11.4 doc-naming drift closed in C4.2 (review pass 10) | SHIPPED + 2 fix bundles |
  | C5 (first prod deploy) | operator-action PAUSE | DEFERRED — operator runs `docs/server-setup.md §1-§16` end-to-end when ready. Stage 12 closure documents what's READY for C5, not what C5 achieves. C5 results paste into Stage 13 prep. | OPERATOR-DEFERRED |
  | C6 (Pilot onboarding doc) | runbook section with SQL + CLI + handoff | ✅ Plus Firebase vs API-key shape distinction; key rotation recipe with audit-preserving revoke (review pass 11 caught DELETE→revoke); cache-propagation timing per-path (API-key ≤60s; JWT up to exp ~1h, review pass 11 caught) | SHIPPED + 1 fix bundle |
  | C7 (this closure) | §14 marked done + plan-vs-reality matrix + .env.example audit + TODO inventory + Stage 13 handoff | ✅ This commit. C5 deferred handled in matrix above; .env.example clean (17 Stage 11+12 vars documented (5 obs + 3 alertmanager + 1 deploy + 4 backup + 4 Caddy)); 4 new TODOs (#45-#48) with explicit triggers | SHIPPED AS DESIGNED |

**Beyond-plan deliverables:**

  - **Review-cadence discipline** — 11 review passes, each
    spawning a small fix-commit. The pattern produced converging
    bug detection (5 → 3 → 2+6 → 2 → 3+2 → 1 → 1+H+L → 0 →
    2+4 → 0+1 → 4) and zero scope-creep cycles. Worth preserving
    as the Stage-tooling default rather than a one-off
    experiment.
  - **`!reset []` Compose override pattern** documented + tested
    via `test:compose-prod` regression script. This is a known
    Compose-v2 footgun that every prod overlay author would have
    to learn the hard way.
  - **Env-substituted secret pattern** (`{$VAR}` in routes.yaml /
    Caddyfile / docker-compose env block) — same shape across 3
    artifacts means operator's `.env` is the single source of
    truth; `deploy.sh git reset --hard` cannot wipe operator
    edits.
  - **`clickhouseProbe` helper** extraction (Stage 11 patterns
    didn't predict the discriminated-union ping return) — pinned
    via test as a sentinel against the bug class.
  - **`pnpm test:compose-prod` regression script** — catches the
    bug class that would otherwise re-emerge on every prod
    overlay edit. Wired into CI.
  - **TODO #46 (CH backup strategy) decision-rationale write-up**
    — the (b) → (a) switch documented with the reasoning behind
    each tradeoff. Future operators evaluating revised constraints
    have the analysis preserved.
  - **Operator runbook "Adding a production project"** section
    captures the manual SQL+CLI workflow with two project shapes,
    cache-propagation timing, invariants, key-rotation recipe.
    Closes §13.10's "MVP первые prod-проекты добавляются
    вручную SQL'ем" with concrete steps.

**TODOs created during Stage 12 (with triggers):**

  - **#45** Zero-downtime rolling deploy (migrate from simple
    recreate). Trigger: sustained RPS > 5 + customer-visible
    502 spikes correlated with deploy timestamps, OR Stage 13
    multi-customer SLA. Plan documented: Caddy load-balanced
    rolling restart with single-`gateway` Compose DNS round-
    robin OR named services — pick at script-commit time.
  - **#46** ClickHouse backup strategy (CLOSED in C4 — picked
    option (a) `BACKUP TO S3` direct with reasoning preserved).
  - **#47** Cloudflare orange-cloud proxy + origin-cert + Real
    IP. Trigger: credential-stuffing / submit-flood / volumetric
    attack, OR geo-distant pilot users where edge caching of
    `/health` would help.
  - **#48** `deploy.sh` re-exec after `git reset` to avoid bash
    script-rewrite footgun. Trigger: any deploy that modifies
    `ops/scripts/deploy.sh` itself. Plan documented:
    `exec "$0" "$@"` after the git-reset diff check.

**`.env.example` audit — all Stage 11+12 vars present:**

  - Stage 11 observability: `PROMETHEUS_METRICS`, `WORKER_METRICS_PORT`,
    `SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `GIT_SHA` ✓
  - Stage 12 Alertmanager: `ALERTMANAGER_PAGERDUTY_KEY`,
    `ALERTMANAGER_SLACK_OPS_URL`, `ALERTMANAGER_SLACK_DEV_URL` ✓
  - Stage 12 deploy: `PROD_API_URL` ✓
  - Stage 12 backup: `B2_BACKUP_BUCKET`, `B2_ENDPOINT`,
    `B2_ACCESS_KEY_ID`, `B2_APPLICATION_KEY` ✓
  - Stage 12 Caddy: `API_DOMAIN`, `GRAFANA_DOMAIN`, `ACME_EMAIL`,
    `GRAFANA_ADMIN_PASSWORD_HASH` ✓
  - Pre-existing: `POSTGRES_URL`, `POSTGRES_TEST_URL`,
    `CLICKHOUSE_URL`, `CLICKHOUSE_TEST_URL`, `REDIS_URL`,
    `FAL_API_KEY`, worker tunables ✓

All required vars documented with operator-actionable comments.
No drift; no gaps surfaced during the 11 review passes.

**Ready for Stage 13 (Pilot) — operator-action sequence:**

  1. **C5 first prod deploy** (deferred from Stage 12): operator
     provisions VPS (or uses existing), runs through
     `docs/server-setup.md §1-§16` end-to-end, fills the smoke
     checklist. Output = §16 checklist results pasted into the
     Stage 13 prep doc.
  2. **PagerDuty + Slack secrets** (Stage 12 D1.1 placeholders
     wait for real values): operator creates PagerDuty Events
     API V2 integration + Slack webhooks per channel, populates
     `ALERTMANAGER_*` vars in `.env`, `docker compose ... --force-
     recreate alertmanager`, synthetic alert smoke-tests the
     wire.
  3. **First pilot project (Cleaner Pro)**: operator follows
     `docs/operator-runbook.md` → "Adding a production project"
     for the Firebase-backed mobile shape, hands off
     `agw_live_*` API key for the backend cron jobs via
     1Password secure-share.
  4. **Monthly restore drill**: scheduled in the operator
     runbook drill log — first entry should land on the 1st
     of the month following pilot launch.
  5. **Sentry per-environment** (D1.1.1 deferred): operator
     creates separate Sentry projects for staging vs prod when
     staging VPS lands.

**Stage 12 closes cleanly with one explicit deferral (C5).**
The deferred work is operator-execution-only — no code or doc
work remains. Stage 13 (Pilot) is unblocked on every code +
docs front; what remains is real-world execution against the
shipped artifacts.

### Этап 13: Pilot
- [ ] Подключить Cleaner Pro.
- [ ] Неделя наблюдения.
- [ ] Постепенный rollout.

---

## 15. Конвенции

Подробные правила — в `CLAUDE.md`. Кратко:

- Бизнес-логика в `services/`. Routes тонкие. SQL только в `repositories/`.
- TS strict, branded types, Zod на границах.
- Custom error classes из `shared/errors/`. Никаких голых `throw new Error`.
- Pino логи. Никогда: тела, токены, ключи.
- TDD для критичных: JWT, API-key, pricing, provider clients, storage.
- Conventional Commits.
- Перед коммитом: `pnpm lint && pnpm test && pnpm tsc --noEmit`.

---

## 16. Закрытые вопросы и решения

| # | Вопрос | Решение |
|---|---|---|
| 1 | `aud` в Firebase JWT | Каждое приложение в своём Firebase-проекте, `aud` = Firebase project ID. |
| 2 | API-ключи fal.ai | `FAL_API_KEY` — **mandatory env var** (без него процесс не стартует). Поле `projects.fal_api_key` — опциональный per-project override; разрешает onboarding нового проекта без admin-вмешательства. Route resolves `apiKey = project.fal_api_key ?? config.FAL_API_KEY`. |
| 3 | Pricing | Operator-curated ручной CSV-импорт (`pnpm sync:pricing-from-csv`); override через `source='manual'`. Автосинк из fal Pricing API отложен — fal его не экспонирует (Stage 9 C4, TODO #40). См. §8.1. |
| 4 | Аутентификация | Два механизма: Firebase JWT для мобилок, наши API-ключи (`agw_live_*`) для бэкендов. Маршрутизация по префиксу токена. |
| 5 | Firebase App Check | Отложено. Решение позже. |
| 6 | Sentry проекты | Один общий для gateway + worker. |
| 7 | Hetzner Managed Postgres | Не существует. Postgres в Docker. Миграция на Ubicloud / Neon при росте. |
| 8 | Файловое хранилище | Используем fal storage через HTTP API. Своего нет. |
| 9 | Fal SDK vs HTTP | Только HTTP через нативный `fetch`. Никаких SDK fal в нашем коде. |

### Открытые вопросы (на будущее)

- [ ] Точный домен для API — выбрать перед prod-деплоем.
- [ ] Шифрование `projects.fal_api_key` через `pgcrypto` — добавить, когда появится первый override.
- [ ] Firebase App Check — пересмотреть после месяца в проде.
- [ ] Sub-keys per project в fal.ai — пересмотреть, если потребуется детализированный fal-биллинг.
- [ ] Стратегия загрузки файлов при добавлении Replicate.

---

*Документ актуализируется по мере развития. Изменения — через PR с указанием рационала.*
