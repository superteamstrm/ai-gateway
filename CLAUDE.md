# CLAUDE.md

Правила для Claude Code при работе в этом репозитории.

> **Старт каждой сессии:** прочитай этот файл и `ARCHITECTURE.md`. Если задача противоречит чему-то в этих файлах — останови работу и спроси.

---

## 1. Что это за проект

AI Gateway — единый прокси-сервер для AI-запросов из приложений компании к fal.ai (и в перспективе другим провайдерам).

- **Полный контекст** → `ARCHITECTURE.md`. Наблюдённые формы API провайдеров → `docs/fal-api-notes.md`, `docs/pika-api-notes.md`.
- **Стек**: TypeScript, Node.js 22, Fastify, pnpm workspaces, Postgres, Redis, ClickHouse
- **Цели MVP** → раздел 1 в `ARCHITECTURE.md`

### Ключевые особенности, которые важно помнить

- **Два механизма авторизации**: Firebase JWT для мобилок, API-ключи `agw_live_*` для бэкендов. Маршрутизация по префиксу токена.
- **Прозрачное проксирование**: клиент указывает `provider`, `model`, `input` — мы передаём `input` провайдеру как есть. Не валидируем содержимое `input`. Единственное исключение — `webhook_url` у Pika: его мы отклоняем с 400 (клиент не должен перенаправлять подписанный нашим секретом колбэк).
- **Три провайдера, два контракта.** Queue (асинхронный): `fal` и `pika` — диспатч через `ProviderRegistry` (`core/providers/registry.ts`), по одному binding'у на провайдера. Chat (синхронный): `google`/Gemini на `POST /v1/chat/completions`. `pika` и `google` — opt-in по наличию ключа в env; без ключа `pika` отдаёт 400 со списком включённых провайдеров, а chat-роут просто не монтируется.
- **Только queue API** fal.ai. Никакого sync-режима.
- **Модель у Pika — это путь.** 117 эндпоинтов `POST /v1/media/{vendor}/{model}/{function}`, поэтому клиентский `model` строит наш исходящий URL и обязан пройти сгенерированный allowlist (`pnpm sync:pika-routes` → `core/providers/pika/pika-routes.ts`). Регулярки по форме НЕ достаточно: `/v1/media/jobs/{id}/content` сам трёхсегментный.
- **Стоимость запроса — со стороны провайдера, а не из прайс-листа.** У обоих queue-провайдеров цену сообщает сам провайдер:
  - `fal` — отдельным billing-events API (`api.fal.ai`, отдельный **admin**-ключ), тянет крон `BillingSyncJob` → ClickHouse `request_billing`;
  - `pika` — инлайном в терминальном `GET /v1/media/jobs/{id}`, который мы и так делаем; недозревшие (`pending`/`unavailable`) дочитывает `PikaBillingSettleJob`.
- **CSV-прайсинг (`pnpm sync:pricing-from-csv`) — только для Gemini.** В `ops/pricing/` лежит ровно один файл, `gemini.csv`. Chat синхронный: биллить постфактум нечего, Google отдаёт лишь счётчики токенов, отсюда двухставочная тарификация. Для queue-провайдеров CSV не нужен.
- **`pnpm reconcile:enter-manual`** — агрегатная сверка оператором, а НЕ основной путь получения стоимости запроса.
- **Загрузка изображений** идёт через fal storage (HTTP API). У нас своего хранилища нет. Pika принимает любой публичный `https://`-URL, поэтому отдельного хранилища под неё нет (не проверено живьём — см. `docs/pika-api-notes.md`).
- **Только HTTP к провайдерам.** Никаких SDK / клиентов (`@fal-ai/client` и подобных). Всё через нативный `fetch`.

---

## 2. Прежде чем писать код

### 2.1 Опиши план

Перед любым модулем больше ~50 строк — опиши план в чате: какие функции/классы, зависимости, структура. Жди подтверждения. Только потом код.

### 2.2 Декомпозируй

Один tool call ≤ 500 строк. Если больше — раздели.

### 2.3 Задавай вопросы

Лучше 2 уточняющих вопроса, чем 200 строк не того кода.

---

## 3. Структура кода

### 3.1 Где что лежит

```
packages/shared/         — типы, схемы, ошибки. Без инфраструктуры.
packages/core/           — бизнес-логика с инфраструктурой.
  src/services/          — бизнес-логика
  src/repositories/      — доступ к Postgres/ClickHouse
  src/providers/         — HTTP-клиенты внешних провайдеров (fal.ai)
packages/gateway/        — тонкий HTTP-слой (Fastify).
  src/routes/            — тонкие handlers (≤30 строк)
  src/plugins/           — auth, rate-limit, error
  src/config.ts          — env-парсинг через Zod
packages/worker/         — тонкий фоновый слой.
  src/index.ts           — entry point, инициализация зависимостей
  src/scheduler.ts       — cron-планировщик
  src/jobs/              — тонкие job-функции
```

Иерархия зависимостей: `shared → core → gateway`, `shared → core → worker`. Никаких циклов. `gateway` и `worker` друг про друга не знают.

### 3.2 Слои не пересекаются

- Route → Service (`core`) → Repository (`core`) → DB.
- Никакого SQL вне `core/repositories/`.
- Никаких `fetch()` к внешним провайдерам вне `core/providers/`.
- Route НЕ обращается к Repository напрямую — только через Service.
- Job в `worker/` НЕ обращается к Repository напрямую — только через Service из `core`.

### 3.3 Запреты на структуру

Без явного разрешения **не**:
- Меняй структуру папок.
- Добавляй крупные зависимости.
- Вводи новые архитектурные паттерны.
- Меняй сборщик, линтер, рантайм.

---

## 4. TypeScript

### 4.1 Строгий режим

- `strict: true`, `strictNullChecks`, `noImplicitAny`.
- `any` — только с TODO-комментарием.
- `unknown` — норма, сужать через type guards или Zod.

### 4.2 Branded типы для ID

```typescript
export type ProjectId = string & { readonly __brand: 'ProjectId' };
export type RequestId = string & { readonly __brand: 'RequestId' };
export type ApiKeyId = string & { readonly __brand: 'ApiKeyId' };
```

### 4.3 Zod на всех границах

Внешние данные (HTTP, env, ответы провайдеров) — через Zod. Без `JSON.parse` напрямую в бизнес-код.

### 4.4 DTO vs внутренние модели

Тип для клиента ≠ внутренний тип. Разные типы + явная функция маппинга.

---

## 5. Ошибки

### 5.1 Иерархия

В `packages/shared/errors/`:

```typescript
abstract class AppError extends Error {
  abstract readonly statusCode: number;
  abstract readonly code: string;
}

class AuthError extends AppError { statusCode = 401; code = 'AUTH_FAILED'; }
class ForbiddenError extends AppError { statusCode = 403; code = 'FORBIDDEN'; }
class ValidationError extends AppError { statusCode = 400; code = 'VALIDATION'; }
class NotFoundError extends AppError { statusCode = 404; code = 'NOT_FOUND'; }
class RateLimitError extends AppError { statusCode = 429; code = 'RATE_LIMIT'; }
class ProviderError extends AppError { statusCode = 502; code = 'PROVIDER_ERROR'; }
class TimeoutError extends AppError { statusCode = 504; code = 'TIMEOUT'; }
```

### 5.2 Запреты

- **Никаких** `throw new Error('...')` в продакшен-коде.
- **Никаких** `catch {}` без логирования и обработки.
- **Никаких** "тихих фолбэков".

### 5.3 Ошибки провайдеров

Любая ошибка от fal.ai (HTTP не-2xx, network, timeout) — оборачиваем в `ProviderError` с оригиналом в `cause`.

---

## 6. Логи

### 6.1 Инструмент

`pino`. Внутри handler — `request.log`. В фоне — `app.log`.

### 6.2 Что логируем

На завершение запроса (info):
- `project_id`, `request_id`, `provider`, `model`, `status`, `latency_ms`, `auth_source`

На ошибку (error/warn): то же + `err`.

### 6.3 Что НЕ логируем НИКОГДА

- Тело запроса (промпты могут быть приватными).
- JWT, API-ключи (даже частично).
- API-ключи провайдеров.
- Содержимое загруженных файлов.

Сомневаешься — не логируй.

---

## 7. Тесты

### 7.1 Слои

| Слой | Тип | Моки / окружение |
|---|---|---|
| `services/` | unit | репозитории, провайдеры |
| `routes/` | integration | поднимаем Fastify, мокаем провайдеров |
| `repositories/` | integration | реальные Postgres и ClickHouse из локального `docker-compose`, отдельные тестовые БД (`gateway_test`) |
| `providers/` | unit | мокаем `fetch` |

#### Тестовые БД

- Postgres и ClickHouse поднимаются один раз через `docker-compose.yml` для разработки. Те же контейнеры используются и для тестов — никаких отдельных контейнеров, никакого `testcontainers` (на MVP).
- Тесты подключаются к **отдельным базам**: `gateway_test` в Postgres, `gateway_test` в ClickHouse. Не к dev-базам.
- Init-скрипты контейнеров создают обе БД (`gateway` и `gateway_test`) при первом старте.
- Connection-strings приходят через env: `POSTGRES_TEST_URL`, `CLICKHOUSE_TEST_URL`.
- Изоляция между тестами — `TRUNCATE TABLE ... CASCADE` (Postgres) и `TRUNCATE TABLE` (ClickHouse) в `beforeEach`. Никаких "общих фикстур", "случайных префиксов" или транзакций с rollback.
- Репозитории принимают connection-string параметром в конструкторе. Если в будущем понадобится `testcontainers` — миграция тривиальна.

### 7.2 TDD для критичных модулей

Сначала тесты, потом код:
- JWT валидация
- API-key валидация
- Pricing calculation
- Provider клиент (fal.ai)
- Storage upload (двухшаговый HTTP-flow, кэш токена)
- Image upload (MIME по сигнатуре)
- Rate limiter

### 7.3 Покрытие

- `services/` — мин. 70%.
- Критичные модули — мин. 90%.

### 7.4 Названия

`describe('JwtService')` → `it('rejects token with expired exp')`. Конкретные сценарии, не `it('works')`.

---

## 8. Безопасность

### 8.1 JWT — полная валидация подписи

Firebase JWT валидируется **с проверкой RS256** через JWKS Google. Никаких "decoded only" сокращений.

- JWKS — `jose.createRemoteJWKSet` (кэш в памяти).
- Результат валидации — Redis, TTL до `exp`.

### 8.2 API-ключи

- Формат: `agw_live_<32_chars_base62>` (prod), `agw_test_<32>` (тест).
- В БД — только `sha256(full_key)`.
- Полный ключ виден владельцу один раз (при создании).
- Кэш валидации в Redis — 60 секунд.
- `last_used_at` обновляется асинхронно через очередь (не в hot path).

### 8.3 Секреты

- Не в git.
- `FAL_API_KEY` (default) — в env.
- `projects.fal_api_key` (override) — plain text в Postgres (TODO: pgcrypto).
- Токен fal storage — в Redis с TTL, не в логах.
- `.env` в `.gitignore`. `.env.example` без реальных значений.

### 8.4 SQL

Только параметризованные запросы. Никогда не интерполируй вручную.

### 8.5 Внешний ввод

Всегда через Zod.

### 8.6 Body limits

- `/v1/images/upload` — 20 MB
- Остальные — 1 MB

### 8.7 CORS

Не настраиваем для мобилок. Для бэкендов с web-частью добавим `projects.allowed_origins` когда понадобится.

---

## 9. БД и миграции

### 9.1 Инструмент

**Drizzle ORM + drizzle-kit** для Postgres. Никакой другой ORM без обсуждения.

ClickHouse — `@clickhouse/client`. Миграции — SQL-файлы, скрипт `scripts/migrate-clickhouse.ts`.

### 9.2 Правила миграций

- Один файл = одна миграция, с timestamp в имени.
- **Никогда** не редактируем применённую миграцию. Только новая поверх.
- Идемпотентные (`IF NOT EXISTS`).
- DDL в одной транзакции, кроме `CREATE INDEX CONCURRENTLY`.

### 9.3 Никакого `SELECT *`

Явный список колонок. Drizzle помогает за счёт типизации.

---

## 10. Внешние HTTP-запросы

### 10.1 Только нативный fetch / undici

Node.js 22 даёт `fetch`. **Не добавляй** axios, node-fetch, got, ky.

Для тонкого контроля (pool, timeouts) — `undici` напрямую.

### 10.2 НИКАКИХ SDK fal.ai

Не добавляй `@fal-ai/client`, `fal-client` или другие SDK fal. Все запросы к fal — через `fetch` напрямую.

### 10.3 Таймауты обязательны

```typescript
const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
```

Без таймаута — запрос зависает и забивает pool.

### 10.4 Ретраи

- Идемпотентные (GET) — до 3 ретраев с экспоненциальным backoff.
- Неидемпотентные (POST /submit) — **без ретраев**. Иначе двойной счёт у fal.ai.
- Загрузка файла в fal storage — **без ретраев**.

---

## 11. Конфигурация

### 11.1 Только через env

Через Zod-схему в `config.ts` на старте процесса. Невалидно → `process.exit(1)`. Никаких "дефолтов на лету".

### 11.2 `.env.example`

Любая новая env-переменная — строка в `.env.example` с комментарием.

---

## 12. Стиль

### 12.1 Линтер

Biome. Перед коммитом:
```bash
pnpm lint && pnpm test && pnpm tsc --noEmit
```

### 12.2 Именование

- Файлы: kebab-case (`jwt-service.ts`).
- Классы/типы: PascalCase.
- Функции/переменные: camelCase.
- Константы: SCREAMING_SNAKE_CASE.
- Тесты: `*.test.ts` рядом с кодом.

### 12.3 Импорты

- Path mapping (`@gateway/services/...`), не `../../../`.
- Группировка: std → external → workspace → local.
- Biome сортирует автоматически.

---

## 13. Git и коммиты

### 13.1 Conventional Commits

```
feat: добавить эндпоинт /v1/queue/submit
fix: исправить таймаут при опросе fal.ai
chore: обновить зависимости
refactor: вынести JWT-валидацию в отдельный сервис
test: добавить тесты для PricingService
docs: обновить ARCHITECTURE.md
```

### 13.2 Атомарные коммиты

Один коммит = одно логическое изменение.

### 13.3 Никогда не коммить

- `.env`
- `node_modules/`
- секреты
- закомментированный код
- `console.log` для отладки

---

## 14. Чего не делать без разрешения

- ❌ Крупные зависимости (ORM, фреймворк, HTTP-клиент).
- ❌ SDK fal.ai (`@fal-ai/client`) — только HTTP через fetch.
- ❌ Своё файловое хранилище (R2, S3, etc.) — только fal storage.
- ❌ Менять структуру папок.
- ❌ `any` без TODO.
- ❌ `console.log` (только `pino`).
- ❌ `JSON.parse` без Zod.
- ❌ `throw new Error('...')` (только классы из `shared/errors/`).
- ❌ `catch {}`.
- ❌ HTTP без таймаута.
- ❌ Ретраи non-idempotent запросов.
- ❌ Интерполяция в SQL.
- ❌ Логировать тела, токены, ключи.
- ❌ "Тихие фолбэки".
- ❌ Коммитить `.env`, secrets, отладку.

---

## 15. В конце сессии

1. `pnpm lint && pnpm test && pnpm tsc --noEmit`.
2. Красное — починить или явно сообщить.
3. Conventional commit.
4. Краткое резюме: что сделано, что осталось.

---

## 16. Непонятно — спроси

Стоп. Спроси. Не угадывай.

Лучший вопрос: "В ARCHITECTURE.md написано X, но задача требует Y. Что делаем — обновляем документ или меняем подход?"

Худшее — молча отклониться от документов и написать "как обычно". У нас не "как обычно". У нас написано как.
