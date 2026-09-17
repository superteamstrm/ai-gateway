# TODO — known tech debt

Items intentionally deferred. Each entry includes the trigger condition that
should bring it back into scope.

## Vitest `fileParallelism: false`

- **Now**: `vitest.config.ts` runs test files sequentially. All integration
  files share the same `gateway_test` Postgres and Redis db=15, so parallel
  execution would race `TRUNCATE` against concurrent inserts.
- **Trigger**: test suite grows past ~300 tests and serialized runs become
  the bottleneck.
- **Plan**: switch to per-worker isolation — schema-per-worker
  (`SET search_path = test_worker_N`) or db-per-worker (`gateway_test_N`),
  and the equivalent for ClickHouse. Repositories already accept a
  connection string parameter, so the migration is contained to the test
  setup layer.

## `ApiKeyService.markUsed` synchronous UPDATE

- **Now**: `markUsed(apiKeyId)` awaits a direct `UPDATE api_keys SET
  last_used_at = ...`. Acceptable today because no caller invokes it yet,
  but Stage 5+ routes will call it on every authenticated request.
- **Trigger**: production p95 latency on `/v1/*` is impacted by the UPDATE,
  or write contention on `api_keys` rows becomes visible.
- **Plan**: enqueue `apikey:used:{id}` events on a Redis stream (or list) at
  request time and drain them from the worker in batched UPDATEs. Service
  signature stays the same; only the implementation moves from
  `await repo.updateLastUsed(id)` to `await redis.xadd(...)` + a worker job
  consuming the stream.

## StatsWriter re-push нарушает FIFO буфера

- **Now**: при ошибке INSERT в ClickHouse `ClickHouseStatsWriter` делает
  best-effort `LPUSH` обратно в `stats:buffer`. Эти события попадают в
  ГОЛОВУ списка, тогда как `LPOP` уже мог забрать более новые события из
  головы первым. FIFO нарушается.
- **Trigger**: появятся события с зависимым порядком (например, start/complete
  пары с парной обработкой даунстримом).
- **Plan**: dead-letter list (`stats:buffer:dead`) с отдельным worker job
  для retry, либо Redis Streams (нативная гарантия порядка + acknowledgement).
- **Текущий impact**: нулевой. ClickHouse сортирует строки по `ts` в
  `ORDER BY (project_id, ts)`, и downstream аналитика всё равно агрегирует по
  временным окнам — порядок прихода батча в CH не имеет значения.

## Multi-statement ClickHouse миграции не атомарны

- **Now**: `runClickHouseMigrations` выполняет statements из одного файла
  последовательно через `client.command`, затем INSERT'ит запись в
  `_migrations`. ClickHouse не имеет настоящих транзакций — между N-м
  statement и `INSERT _migrations` нет атомарности. Сейчас покрыто
  инвариантом DDL-idempotent (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE
  IF EXISTS`).
- **Trigger**: появятся миграции с зависимыми statements, где идемпотентность
  через `IF NOT EXISTS` не покрывает (DML, MUTATIONS, attach/detach,
  `INSERT ... SELECT`).
- **Plan**: либо чанки по одному statement на файл, либо runner с staging
  table и две-фазным commit. Решение принять, когда такие миграции
  понадобятся.

## Redis operations in core services lack per-call timeouts

- **Now**: `JwtService.verify`, `ApiKeyService.verify`, `ApiKeyService.markUsed`
  and `PricingService.getPrice` all call `redis.get/set/del` without per-call
  timeouts. `ioredis`'s `maxRetriesPerRequest: 3` (set in `createRedisClient`)
  bounds per-command retry attempts but does not bound total wall time — a
  hung Redis can stall a request for ~30s before the connection is force-closed.
  `StatsBuffer.emit` is the only exception (50ms Promise.race timeout, see
  Stage 3 C8).
- **Trigger**: integration into the request hot path (Stage 5+ `/v1/*` routes)
  + any production incident where Redis stalls but doesn't refuse connections.
- **Plan**: extract `withTimeout(promise, ms)` into
  `packages/core/src/cache/with-timeout.ts`. Wrap every service-level Redis
  call with a default 50–100ms timeout for reads and 200ms for writes. On
  timeout: emit `<service>_cache_timeout_total{op}` and fall through to the
  source (DB / verifier). Mechanical once the helper exists.

## Redis cache values parsed without schema validation (Jwt/ApiKey)

- **Now**: `JwtService.verify` and `ApiKeyService.verify` both do
  `JSON.parse(cached) as AuthenticatedContext` on Redis cache hits.
  `PricingService.getPrice` had the same shape until the Stage 3 C7+1 refactor
  introduced Zod-validated parse + DEL-and-fall-through on corruption.
- **Trigger**: corrupted or wrong-shape value in Redis (schema change, manual
  write, parallel-deploy version skew) makes the consuming service return
  malformed `AuthenticatedContext` or crash on a property access.
- **Plan**: define `AuthenticatedContextSchema` (single source for both
  services) and apply the same parse-or-DEL-and-fallthrough pattern used in
  `PricingService`. Increment `<service>_cache_corruption_total{type}` on bad
  values. Mechanical refactor; can land alongside the timeouts task above.

## StatsBuffer.emit overflow check (LLEN + LPUSH) is not atomic

- **Now**: `emit` reads `LLEN`, branches on overflow, then `LPUSH`es if
  under the cap — two separate Redis commands. N concurrent `emit` calls
  can all observe `LLEN < maxLength` simultaneously and each proceed to
  `LPUSH`, briefly exceeding `maxLength` by up to N (N is bounded by
  in-flight HTTP request concurrency).
- **Trigger**: sustained breach >5% over `maxLength` in production
  (`stats_emit_failed_total{reason='buffer_overflow'}` rate climbing or
  `LLEN` consistently above the configured cap).
- **Plan**: replace the two-command sequence with a Lua script that does
  the LLEN-check + LPUSH atomically in a single Redis round-trip. Optional
  bonus: same script can trim if a hard cap is needed later.
- **Current impact**: minimal. Over-cap by a handful of items per
  concurrent burst is bounded by request concurrency; the metric still
  records every drop accurately.

## `RateLimitError` class is currently unused

- **Now**: `shared/errors/app-error.ts` exports `RateLimitError` (429 /
  `RATE_LIMIT`) and the gateway error handler maps it to the standard
  envelope, but no service emits it yet. The error class is sitting
  there for consumers.
- **Trigger**: Stage 7 (Rate limiting) implementation — sliding-window
  Redis sorted set per project, emits `RateLimitError` on breach with a
  `Retry-After` header.
- **Plan**: implement `RateLimitService` in `@ai-gateway/core` with
  `consume(projectId)` returning ok / throwing `RateLimitError`. Plug it
  into the auth-plugin scope so every /v1/* request is rate-checked
  after auth succeeds. Tests cover sliding-window correctness, custom
  per-project limits via `projects.rate_limit_rpm`.

## `FAL_API_KEY` override stored plain text in Postgres

- **Now**: `projects.fal_api_key TEXT NULL` is per-project override for
  the default `FAL_API_KEY` env. ARCHITECTURE.md §12 acknowledges this
  as a temporary trade-off — encryption deferred until the first
  override exists. Migrated from §12 to this TODO so it's tracked with
  trigger conditions.
- **Trigger**: first project actually sets `projects.fal_api_key` to a
  non-null value. Until then, the column is unused everywhere and the
  risk is zero.
- **Plan**: enable `pgcrypto` extension and switch the column to
  `BYTEA`-encrypted via `pgp_sym_encrypt(value, $MASTER_KEY)`. The
  master key lives in `FAL_KEY_ENCRYPTION_KEY` env (rotated separately
  from the default `FAL_API_KEY`). Read path: `pgp_sym_decrypt(col,
  $MASTER_KEY)` in the project repo. Migration is single-statement —
  rewrite the column with the encrypted form, then change the type.
- **Open question**: rotation strategy if `FAL_KEY_ENCRYPTION_KEY`
  itself needs to be rotated. Defer until override exists.

## Error code `TIMEOUT` is ambiguous across surfaces

- **Now**: `TimeoutError (504, code='TIMEOUT')` is the single class for
  every wall-time-exceeded scenario. Today it's only used for outbound
  `fetch` calls to fal (provider timeout), but the code name doesn't
  carry that context.
- **Trigger**: a second distinct timeout scenario lands — most likely
  Stage 6 (image upload to fal storage has its own per-call timeout
  expectation that's different from queue ops) or Stage 9 (cron-job
  budgets for sync-fal-pricing / reconcile-fal-usage need their own
  failure semantics that operators page on differently).
- **Plan**: split into named codes — `PROVIDER_TIMEOUT` (any fetch to
  an external provider), `STORAGE_TIMEOUT` (fal storage upload),
  `JOB_TIMEOUT` (our own scheduled tasks). Add specific classes
  (`ProviderTimeoutError`, etc.) that all extend `TimeoutError` for
  backward-compatible catch behavior. Keep `TimeoutError` as the base
  so existing `instanceof TimeoutError` checks continue to work.
- **Текущий impact**: нулевой — single use site means no ambiguity in
  alerts yet. Adding the dimension when there's literally one bucket
  would be premature.

## `retryFetch` retry-decision duplicated in pollStatus.onAttempt

- **Now**: `FalQueueProvider.onRetryAttempt` re-derives the
  `failed && info.attempt < info.totalAttempts - 1` decision that
  `retryFetch` already evaluates internally to choose between
  "sleep and retry" vs "exit the loop". Two lines duplicated; callers
  don't see the duplication but it's a divergence risk.
- **Trigger**: second consumer of `retryFetch` (Stage 6 image upload
  uses retry too, or a Replicate provider post-MVP). Three call sites
  open the door for one of them to compute it differently.
- **Plan**: have `retryFetch` pass an explicit `willRetry: boolean`
  field into the `onAttempt` callback so observers receive the
  computed decision rather than reproducing the predicate. Single
  source of truth for "is this attempt followed by a retry".
- **Текущий impact**: nil. The exact-count regression tests on
  `provider_retry_attempt_total` and `logger.warn × N` would catch
  any divergence the moment it happens.

## `assertSameOrigin` / `retryFetch` / `computeBackoffMs` живут в провайдер-локальном helpers.ts

- **Now**: Stage 4 кладёт эти три helper-функции в
  `packages/core/src/providers/fal/helpers.ts` — рядом с единственным
  consumer'ом (`FalQueueProvider`). URL-origin guard и full-jitter
  backoff — generic HTTP-утилиты, но пока что нужны только тут.
- **Trigger**: появление второго consumer'а. Вероятнее всего Stage 6
  (`FalStorageProvider` для image upload, или Replicate provider в
  ближайший пост-MVP).
- **Plan**: переехать в `packages/core/src/http/` (новый барель с
  `retryFetch`, `assertSameOrigin`, `computeBackoffMs`). Импорты
  обновить, тесты следуют за исходником. Pure rename — нулевой риск
  регрессий.
- **Текущий impact**: нулевой. Дополнительный consumer запустит
  миграцию в момент его создания.

## #15 Submit orphan detection — fal job без DB row

- **Status**: PARTIALLY CLOSED by Stage 8. Stage 9 full closure pending —
  see "Stage 9 partial close" subsection.
- **Now**: Stage 5 идёт по варианту "provider.submit → INSERT requests"
  (see Stage 5 plan, open point #1). Если INSERT падает после
  успешного `provider.submit`, у fal остаётся job, который мы
  оплатили, но у нас нет соответствующей строки в `requests` →
  оркестрация невозможна, `poll-stale-jobs` его не найдёт (он
  выбирает по `status IN ('queued', 'in_progress')`).
- **Trigger**: Stage 8 worker. Параллельно — если в проде увидим
  divergence между `submit success count` (provider-side) и
  `requests INSERT count` (DB-side).
- **Plan**: новая job `detect-orphan-fal-jobs` (раз в 15 мин)
  — `GET https://queue.fal.run/<...listing endpoint...>` или
  scan последних submit-логов provider'а; cross-reference с
  `requests.external_id`. Что не нашлось — эмитим
  `worker_orphan_fal_jobs_total{provider}` + структурированный
  error log для алерта оператора. На MVP delete не делаем
  (TTL fal storage сам подтянет).
- **Stage 8 partial close**: PollStaleJobsJob's ancient-row branch
  (created_at >1h since insert and still in_flight) marks the row
  `timeout` without a fal call. This catches the **orphan-with-DB-row**
  shape — submit succeeded, INSERT succeeded, then the poll path
  failed silently (network, timeout, etc.). The row gets resolved
  within 1h of going silent rather than sitting forever.
- **What's still open**: the **orphan-without-DB-row** shape —
  fal accepted the job but our INSERT failed before recording
  `external_id`. No row exists for `poll-stale-jobs` to scan.
  This requires fal's Usage API to discover.
- **Stage 9 path REVOKED (C4 discovery)**: the D1 plan was to close
  the orphans-without-DB-rows shape via `reconcile-fal-usage`
  cross-referencing fal's daily-usage listing against
  `requests.external_id`. Stage 9 C4 real-curl discovery proved
  fal does NOT publicly expose a Usage API at any URL — there's
  no listing to cross-reference. The Stage 9 closure path is
  unreachable until fal exposes a programmatic billing surface
  (tracked in TODO #40 "fal Pricing/Usage API когда появится").
  Until then, #15 stays at Stage 8 partial-closure status: the
  orphan-WITH-DB-row shape is handled by PollStaleJobsJob's
  ancient-row branch; the orphan-WITHOUT-DB-row shape stays open.
- **Текущий impact**: нулевой пока INSERT не падает. Postgres-сосед
  локально, p99 INSERT <5ms, вероятность edge-case низкая, но
  ненулевая в долгосрочной перспективе.

## `/v1/queue/status` aggressive-polling — Redis throttle

- **Now**: Stage 5 sync-poll'ит fal на каждом `/v1/queue/status`
  вызове для non-terminal requests. ARCHITECTURE.md §10.2
  рекомендует клиенту backoff 2s/4s/8s/16s, далее 30s — но
  ничего не запрещает клиенту опрашивать чаще. Без throttle
  агрессивный клиент может амплифицировать нагрузку на fal в
  N× (N = частота клиента).
- **Trigger**: один из:
  - наблюдение в проде: rate(`gateway_requests_total{status='queued'}`
    per project) > 30 req/min на конкретном `request_id`.
  - первая жалоба от fal на превышение rate limit'а с нашей стороны.
- **Plan**: в `QueueService.getStatus`, перед вызовом
  `provider.pollStatus`, прочитать `status:throttle:{request_id}`
  из Redis. Если есть свежий cached status — вернуть его (TTL ~2s).
  Если нет — вызвать pollStatus, записать результат с TTL 2s.
  Эффект: даже при 100 req/sec от клиента, fal видит максимум
  1 запрос в 2с per request_id. Sliding-window throttle на
  project_id — отдельная история (Stage 7 RateLimitService).
- **Текущий impact**: пилотный клиент (Cleaner Pro) ожидается
  с разумным polling — пока не делаем.

## `requests.status` / `requests.auth_source` — text enum, не pgEnum

- **Now**: Stage 5 S3 определил `status` и `auth_source` через
  Drizzle `text({ enum: [...] })`. Drizzle генерирует это как
  `TEXT NOT NULL` без `CHECK` constraint'а — enum существует
  ТОЛЬКО на TypeScript-стороне, что-то вроде "комментария для
  компилятора". Любой SQL-путь в обход Drizzle (manual
  `INSERT`, raw `UPDATE`, legacy job, миграция с copy-paste
  ошибкой) запишет произвольный текст в колонку, и БД примет.
  ApiKeyService / projects.status имеют ту же проблему — это
  системная привычка, не баг конкретно requests.
- **Trigger**: один из:
  - появление второго provider'а с другим набором status'ов
    (например Replicate использует `starting / processing /
    succeeded / failed`); смешивание лексикона на одной колонке.
  - первый integrity audit, который найдёт orphan-value в проде
    (наблюдательно через `SELECT DISTINCT status FROM requests`).
  - решение пойти в federated multi-region setup, где
    schema-drift между нодами становится реальной угрозой.
- **Plan**: миграция, которая:
  1. `CREATE TYPE request_status AS ENUM (...)` + `CREATE TYPE
     auth_source AS ENUM ('jwt', 'api_key')`.
  2. `ALTER TABLE requests ALTER COLUMN status TYPE request_status
     USING status::request_status` (двух-фазная: сначала backfill
     bad rows если есть, потом ALTER).
  3. То же для `auth_source`, `projects.status`.
  4. Drizzle-сторона: `pgEnum('request_status', [...])` вместо
     inline `text({ enum: [...] })`. Тип-выводы остаются те же,
     но БД теперь enforce'ит.
- **Текущий impact**: нулевой при дисциплине "всё через Drizzle".
  Риск — единственная raw-SQL миграция, написанная руками, может
  тихо протащить мусорное значение и заразить отчёты / биллинг.

## `queue getStatus` stale-observer warn-log — нет event tag и counter'а

- **Now**: `QueueService.getStatus` логирует warn при terminal
  protection no-op (когда наша view stale и DB уже terminal):
  ```ts
  logger.warn(
    { requestId, observedStatus },
    'queue getStatus: terminal-protection no-op (stale observer)',
  );
  ```
  Нет `event: 'stale_observer'` tag'а — фрагментирует Sentry
  grouping по `requestId` (high cardinality). Нет counter'а — не
  видно baseline rate, чтобы понимать когда spike начался.
  Сравнить с orphan_request log в `submit` (после S5 ревью item 1
  он structured + tagged).
- **Trigger**: Stage 11 (Prometheus + Sentry wiring). Точечная
  необходимость — когда понадобится дашборд "rate of stale-observer
  events" или Sentry start grouping by event tag.
- **Plan**:
  1. Добавить `event: 'stale_observer'` в payload warn log.
  2. Добавить counter `gateway_stale_observer_total` (bounded labels:
     `operation` = 'getStatus' пока единственное место; будущие
     observers Stage 8 sweeper'а добавят свои значения).
  3. emit'ить counter РЯДОМ с warn log'ом — `metrics.inc(...)` в той
     же ветке `if (!applied) { ... }`.
- **Текущий impact**: нулевой пока нет Prometheus экспортера. На
  MVP race scenario крайне редкий (требует одновременной активности
  route + Stage 8 sweeper, а sweeper'а пока нет вообще).

## Client-disconnect cancellation для outbound fetch в routes

- **Now**: Stage 5 S6/S7/S8 routes НЕ форвардят `request.signal` в
  `queueService.submit/getStatus/getResult`. Provider'у уходит только
  внутренний `AbortSignal.timeout(30_000)`. Если клиент дисконнектит
  (curl Ctrl+C, mobile app закрывается) — outbound запрос к fal
  продолжается до завершения или таймаута. Считается мелким минусом
  на MVP: fal в любом случае оплачивается за started job, отмена
  retrieve'а нашего ответа ничего не сэкономит.
- **Trigger**: одно из:
  - First fal latency regression where clients start disconnecting
    en masse during slow polls, и мы хотим освободить outbound pool
    быстрее.
  - Fastify патч-релиз, который чинит `request.signal` семантику
    ("aborts on client disconnect" вместо текущего "aborts when
    request body consumed ~40ms in").
  - Upgrade на Fastify 6+ с новой ABI.
- **Plan**: одна из:
  1. Listen `request.raw.socket` close events manually, build our own
     AbortController scoped to the handler lifecycle. Verify with
     repro: подключить, отправить, обрубить connection — fetch
     должен прерваться. Если работает — wrap в helper'е
     `createClientDisconnectSignal(request: FastifyRequest)`.
  2. Дождаться Fastify upstream fix и просто разкомментировать
     `signal: request.signal` в трёх routes.
- **Why это сейчас bug, не дизайн**: Изначально S6 commit пихал
  `signal: request.signal` в provider chain. Получалось 504 TIMEOUT
  за ~50ms на каждый запрос (`AbortError` из undici, через наш
  TimeoutError mapping). Воспроизводимо и на Node 20.20, и на
  Node 22.22 — это поведение Fastify v5, не Node-версионный баг.
- **Текущий impact**: нулевой на happy path. Outbound запросы к fal
  отрабатывают нормально с 30s timeout (нашим), не зависят от
  request.signal. Single-process orphan тоже минимальный — fal
  принял job, мы ему уже ничего не должны.

## `AppOptions.storage.defaultFalApiKey` plain string — log-leak risk

- **Now**: Stage 6 C6/C7 passes the env `FAL_API_KEY` through
  `AppOptions.storage.defaultFalApiKey: string`. If anything ever
  logs `appOptions` or `request.routeOptions` for debugging, the
  key ends up in plain-text in pino output → Sentry → log
  aggregators. The Stage 5 S2 info-leak guard catches the
  response-body path; the log path has no such enforcement.
- **Trigger**: одно из:
  - first time someone adds `request.log.debug({ options: ... })`
    or similar for debugging.
  - integration with a log scrubber (Sentry's `beforeSend`,
    pino's `redact` option) that needs an explicit list of
    keys to scrub — and the FAL_API_KEY field isn't on the list.
  - security audit before pilot deploy.
- **Plan**: introduce a `SecretString` branded type in
  `packages/shared/`:
  ```ts
  type SecretString = { readonly __secret: 'SecretString'; toJSON(): string };
  function toSecret(value: string): SecretString;
  ```
  - `toJSON()` returns `'[REDACTED]'` so JSON.stringify, pino,
    Sentry's automatic serialization all see the redacted form.
  - Branded type forces explicit `.reveal()` call to get the raw
    value at the point of use (provider.upload, fetch headers).
  - Apply to: `Config.FAL_API_KEY`, `ProjectSummary.falApiKey`,
    `AppOptions.storage.defaultFalApiKey`,
    `QueueServiceOptions.defaultFalApiKey`.
- **Текущий impact**: zero on the response-body path (already
  guarded). Non-zero on log paths if anyone writes a debug log
  containing the options object before we patch this. No live
  incident yet.

## Gated integration test per external provider on first real token use

- **Now**: Stage 2 JwtService unit tests use a locally-generated
  RS256 keypair via `createLocalJWKSet`. They never touch Google's
  JWKS endpoint. The Stage 6 C6 review found the JWKS URL was
  pointing at `/robot/v1/metadata/x509/` (PEM certs) instead of
  `/service_accounts/v1/jwk/` (JSON Web Key Set). Every real
  Firebase JWT failed with `JWKSInvalid: JSON Web Key Set
  malformed`. Surfaced only by a real curl with a real Firebase
  token, 4 months after the code shipped.
- **Trigger**: any time a new external provider integration ships
  (current: Firebase JWT, fal queue, fal storage; future: Replicate
  queue, Stripe webhooks, etc.). The unit-mocks-vs-reality gap
  applies to all of them — generic patterns drift between docs
  and actual behavior.
- **Plan**: pre-merge checklist item — "for any new external
  provider integration, add a gated integration test (`FAL_LIVE_TEST`-
  style env switch) that runs against the real upstream BEFORE
  the first production traffic." Concrete artifacts:
  - For JwtService: `jwt-service.live.test.ts` gated by
    `FAL_LIVE_TEST=1` + `FIREBASE_JWT_FOR_LIVE_TEST`. Verifies
    fresh JWT → Google JWKS reach → signature validates →
    AuthenticatedContext returned. Bug discovered in Stage 6
    would have been caught at Stage 2 closure.
  - For fal queue: ✅ already done — `fal-queue-provider.live.test.ts`
    (Stage 4 C7) + `queue.live.test.ts` (Stage 5 S10).
  - For fal storage: ✅ already done — `upload.live.test.ts`
    (Stage 6 C10). This is what surfaced the multipart-vs-raw-bytes
    bug in C3.
  - For Replicate (post-MVP): live test from day 1.
- **Текущий impact**: the JWKS bug took ~10 minutes to find and
  fix once it surfaced — but it surfaced 4 months after the code
  shipped. A gated integration test at Stage 2 closure would have
  caught it then, when the code was fresh. The cost-of-fix grows
  with time-from-introduction; live tests are the cheapest
  insurance.

## Unlimited rate-limit tier — admin / internal projects

- **Now**: Stage 7 wires `projects.rate_limit_rpm IS NULL` →
  `DEFAULT_RPM = 60`. Every project has a finite quota; there's no
  way to say "this project bypasses rate-limit entirely". Adequate
  for the pilot (Cleaner Pro and other end-user projects), but
  blocks one scenario: an internal admin/monitoring project that
  should hit `/v1/queue/status` once per second per request_id
  during health checks would breach 60 RPM on its own.
- **Trigger**: first request for "this project is admin/internal,
  give it unlimited" — typically the ops dashboard project, or a
  load-tester used by the platform team.
- **Plan**: add `projects.rate_limit_unlimited BOOLEAN NOT NULL
  DEFAULT FALSE` column. `RateLimitService.consume` short-circuits
  (returns `{allowed: true}` without touching Redis) when
  `rate_limit_unlimited=true`. Counter still emits `'allowed'`
  metric so the volume is visible — just not blockable.
- **Why not now**: the current 60-RPM-with-override pattern handles
  every tenant we have. Adding a boolean column before there's a
  consumer adds a migration + service branch + test cases with
  zero functional value. Premature.
- **Why not `rate_limit_rpm = 0` or `999999`**: ambiguous sentinel.
  0 means "block everything" in any reading; 999999 means "very
  high quota" not "unlimited" and changes the metric meaning. An
  explicit boolean is unambiguous and forward-compatible.

## #25 ZSET memory growth for rate-limit keys (Stage 7)

- **Status**: PARTIALLY CLOSED by Stage 8 — Scheduler + Job
  infrastructure now exists. See "Stage 8 partial close"
  subsection.

- **Now**: Stage 7 C1 sets `PEXPIRE` after every successful ZADD,
  so a project that goes silent for 60s has its ZSET garbage-
  collected by Redis automatically. But a *very* active project's
  ZSET holds up to `rate_limit_rpm` members at any moment (default
  60 — tiny). Memory per project: ~60 × (timestamp + suffix +
  Redis-overhead) ≈ 4 KB worst case. For 1k active projects: ~4
  MB. Negligible on the docker-compose 4 GB Redis allocation.
- **Trigger**: one of:
  - Active project count grows past ~10k (~40 MB ZSET footprint).
  - `INFO memory` shows `used_memory_dataset_perc` climbing
    sustainably with `ratelimit:` keys as the dominant prefix.
  - Per-project rate_limit_rpm bumps to 600+ (10× members).
- **Plan**:
  1. SCAN-based sweeper job (Stage 8 worker) — every 5 min, scan
     `ratelimit:*` keys, ZCARD each, DEL if empty. Redundant with
     PEXPIRE but catches keys with stale entries that haven't
     been touched.
  2. Per-project ZSET trimming on every ADD: `ZREMRANGEBYRANK
     key 0 -(limit+1)` after ZADD — keeps the ZSET at exactly
     `limit` members. Wastes one extra Redis op per request;
     consider only if the SCAN sweeper isn't enough.
- **Текущий impact**: nil on MVP scale. The 60-RPM cap on members
  means each ZSET is bounded by the limit anyway; the only growth
  vector is project count, which is also bounded.
- **Stage 8 partial close**: the Scheduler / SCAN-sweeper infra
  now exists (Scheduler + Job interface). When this TODO triggers,
  the new sweeper is a `class TrimRateLimitKeysJob implements Job`
  + `scheduler.schedule(...)` in worker/di.ts — no scheduling
  primitive to build. Reduces this from a multi-commit Stage to
  a single commit.

## #32 Worker startup race window (signal handlers not installed)

- **Now**: Stage 8 C4/C5 documents the gap between worker boot and
  `installSignalHandlers` as acceptable — "до этого SIGTERM
  прерывает процесс без graceful, это OK, ещё ничего не работает."
  In normal operation the gap is microseconds. Validated for
  current scope: nothing scheduled before signal handlers, eager
  `pingInfrastructure` is the only async I/O before handlers
  install, and it bounds at the per-client default timeout.
- **Trigger** (concrete — any one of these, OR-style):
  - Kubernetes `kubectl get events --field-selector
    reason=Killing` shows ≥1 pod terminated with `Reason: Killing`
    BEFORE the worker's log line `"Worker ready — scheduler
    running"` appears in pod stdout. Single occurrence is enough
    — it means a node drain or eviction landed inside the boot
    window in production.
  - `worker` deployment restart count > 3 in any rolling 1h
    window AND log inspection of the restarted pods shows the
    last log line as `"Worker starting"` or `"Worker
    infrastructure ping ok"` (never reached `"Worker ready"`).
  - `pingInfrastructure` p95 in production > 500ms (measure by
    diffing the `"Worker starting"` and `"Worker infrastructure
    ping ok"` log timestamps in Loki / Sentry breadcrumbs). Long
    pings widen the race window from microseconds to
    half-seconds, making the OR-trigger above more likely.
- **Plan**: install signal handlers BEFORE `pingInfrastructure`,
  using a `pendingShutdown` flag that defers actual cleanup until
  deps are constructed. Adds ~10 lines of state machine glue. Pin
  the new ordering with a unit test that asserts
  `installSignalHandlers` is called before any `await` in `main()`.
- **Текущий impact**: zero observed. Eager ping (Stage 8 C5) is
  the only async call in the gap; typical wall-time is <50ms;
  Kubernetes terminationGracePeriodSeconds is 30s by default
  so the window is statistically negligible.

## #33 Production builds run TypeScript via tsx (not pre-compiled)

- **Now**: Stage 8 C5 Docker runtime uses `tsx` to execute `.ts`
  source directly. Workspace packages declare `main` / `exports`
  pointing at `./src/index.ts` to support dev (`tsx watch`) — and
  the runtime image preserves that convention rather than building
  to `dist/index.js`. Trade-off: ~100ms per process startup vs the
  complexity of dual-resolution `main`/`exports` or a publishConfig
  rewrite step. Worker / gateway restart only on deploys, not
  per-request, so the overhead is irrelevant on the hot path.
- **Trigger** (concrete — any one of these):
  - Cold-start p50 in production > 2500ms (measured kubelet
    `PodScheduled` → first `/health` 200 OK; track via Prometheus
    `kube_pod_status_ready` minus `kube_pod_start_time`). Means
    rolling deploys take long enough that operators feel it.
  - CI pipeline test stage wall-time > 8 minutes AND profiling
    shows >20% of that spent in tsx parse phase (run
    `pnpm vitest run --reporter=verbose` and grep for "transform"
    timings — currently <500ms across the full suite).
  - Move to a serverless / FaaS deploy target with SLO on
    cold-start (e.g. Cloud Run with min-instances=0 + per-request
    billing — every cold start pays the tsx parse).
  - Any production tracing shows tsx adding p99 > 50ms to
    per-request latency (would indicate a tsx regression that
    requires bisect + report upstream BEFORE switching builds).
- **Plan**: add an `esbuild` bundle step per entry point —
  produces a single self-contained `packages/<x>/dist/index.js`
  with all workspace deps inlined. Dockerfile switches runtime
  CMD to `node packages/<x>/dist/index.js`. Estimated ~500ms
  build, 0ms startup. Bundles aren't published — they're
  Docker-image artifacts. Pin success with a cold-start
  benchmark added to the CI pipeline.
- **Текущий impact**: zero in production. The tsx overhead is
  amortized across a process lifetime measured in hours.

## #34 cron-parser + node-cron — двойная dep на cron-валидацию

- **Now**: Stage 9 C1 ships TWO cron-parsing libraries in the
  worker bundle:
  - `node-cron` — actually fires the cron ticks (runtime).
  - `cron-parser` — used in `Scheduler.scheduleCron`'s
    `assertCronExpression` for fail-fast validation. We chose
    cron-parser because its diagnostic error messages on
    malformed input are MORE useful than node-cron's generic
    "Validation error" — the operator who mistypes a cron
    expression in an env var benefits from "Expected number,
    received 'abc'" over "Validation error".
  Footprint cost: ~50 KB extra (cron-parser pulls luxon as
  a transitive dep for timezone support we don't use yet).
- **Trigger** (concrete):
  - Bundle audit shows worker / gateway image size > 300 MB OR
    `node_modules/cron-parser` + `node_modules/luxon` together
    contribute > 5 MB to the final image layer.
  - First time someone runs `pnpm why luxon` and asks "why
    is this in the image."
  - Move to ESM-bundle build (TODO #33) — bundler reports
    both libraries, prompts cleanup.
- **Plan**: remove `cron-parser` from deps. Replace
  `assertCronExpression` with `try { cronSchedule(expression,
  () => {}, { scheduled: false }); } catch (err) { ... }` —
  exercises node-cron's own parser without registering a real
  task. Diagnostic message would be poorer (just node-cron's
  "Validation error"); add an `expression` field to the
  ValidationError message so operators at least see WHICH
  expression failed, even if they don't get the WHY.
- **Why deferred**: <5 KB of bundle bloat at MVP scale is
  invisible. cron-parser's better error messages save
  operator-debugging time which is worth more than the bundle
  cost until the bundle cost is actually measurable. Pin the
  trade-off at the limit (bundle audit) rather than the
  perception (extra dep).
- **Текущий impact**: nil. Bundle isn't audited; both libs
  load lazily on first cron schedule.

## Worker multi-process distributed lock

- **Now**: Stage 8 Scheduler holds a per-job in-flight mutex
  in-memory. With `worker × 1` (ARCHITECTURE.md §13.2) this is
  enough — only one process schedules ticks, the mutex prevents
  overlap within that process. JSDoc on the Scheduler class makes
  this invariant explicit.
- **Trigger**: scale worker to 2+ replicas. Each replica would
  independently tick `flush-stats` / `poll-stale-jobs`, doubling
  fal Status API calls AND racing on `findStaleInFlight` (both
  fetch the same 50 rows; only one wins the WHERE clause filter,
  but both spend the fal API call).
- **Plan**: per-job Redis-distributed lock via `SET key value NX
  PX <ttl>` pattern, where `value` is a unique tick-id and `ttl`
  is slightly longer than max tick duration. Each Scheduler
  attempts `SET ratelimit:job:<name>:lock <tickId> NX PX 60000`
  at tick start; loser skips with `outcome: 'overlap'`. Release
  via `EVAL "if get == tickId then del" END` so a slow tick
  can't accidentally release a successor's lock. Stage 7 already
  has the Lua infrastructure for this pattern.
- **Текущий impact**: zero. Single-replica deployment is the spec
  for MVP. The mutex is the right shape; what changes is its
  storage (memory → Redis) when we scale.

## findStaleInFlight composite index

- **Now**: Stage 8 C3 ships
  `SELECT ... WHERE status IN ('queued', 'in_progress') AND
   created_at < $1 AND (last_polled_at IS NULL OR last_polled_at < $2)
   ORDER BY created_at ASC LIMIT 50`.
  Postgres uses `idx_requests_status` partial index (from Stage
  5 S3 migration) which already filters `status IN ('queued',
  'in_progress')`. With ≤10k in-flight rows that index alone is
  fast (≤1ms). Beyond that, the `created_at` + `last_polled_at`
  filters scan via table.
- **Trigger**: one of:
  - >100k rows in `requests` table with any in-flight status
    (analytics queries get slow even on partial-status index)
  - `pg_stat_statements` shows `findStaleInFlight` p95 > 100ms
  - Worker tick wall-time exceeds 5 minutes (scheduler skips
    next tick due to overlap mutex; sustained → backlog grows)
- **Plan**: composite index
  `CREATE INDEX CONCURRENTLY idx_requests_stale_inflight
   ON requests (status, created_at, last_polled_at)
   WHERE status IN ('queued', 'in_progress');`
  The partial WHERE clause means the index ONLY covers in-flight
  rows; terminal rows don't bloat it. `CONCURRENTLY` so the
  migration doesn't lock the table.
- **Текущий impact**: nil at current scale (~hundreds of
  in-flight rows max). Premature optimization for now.

## StatsBuffer.emit теряет события при недоступности Redis

- **Now**: на любую ошибку Redis (`redis_timeout`, `redis_error`,
  `buffer_overflow`, `serialization_error`) `StatsBuffer.emit` swallow'ит
  ошибку и инкрементит `stats_emit_failed_total{reason=…}`. Событие
  утеряно.
- **Trigger**: `rate(stats_emit_failed_total{reason='redis_error'})`
  устойчиво выше X событий/минута в проде (точное X определим, когда увидим
  baseline).
- **Plan**: writeahead log на диск (append-only файл с ротацией) либо
  прямой fallback INSERT в ClickHouse в обход буфера.
- **Текущий impact**: статистика неполная при инциденте Redis, но **запросы
  не теряются** (метрика гейтит только observability, не критический путь).

## #35 `billing_reconciliation` lacks `updated_at` column

- **Now**: Stage 9 C2 ships the table with `created_at` only
  (first-write timestamp, preserved through `ON CONFLICT DO
  UPDATE` re-runs). There is no `updated_at` column. If a row
  for May 18 was first written at 06:30 UTC May 19 then
  re-reconciled manually at 14:00 UTC May 20 (operator fix after
  fal support ticket), the row reflects the LATEST values but
  there's no DB-side audit trail of WHEN the update happened.
- **Trigger** (concrete):
  - First pilot incident where an operator says "why did
    yesterday's drift go from 8% (red dashboard) to 0.3%
    (silent)?" and we can't answer without git-archeology on
    operator runbook actions.
  - Audit requirement from finance ("prove what the reconcile
    job saw vs what was manually corrected").
  - >5 `upsertByPeriod` invocations per day for the SAME
    `period_date` in production (excluding the initial write
    + one manual fix — implies an automation loop that's
    silently overwriting).
- **Plan**: ALTER TABLE billing_reconciliation ADD COLUMN
  updated_at timestamptz NOT NULL DEFAULT now(); plus a Postgres
  trigger `ON UPDATE SET updated_at = now()` (Drizzle doesn't
  emit triggers natively — write the trigger in a follow-up
  migration file by hand).
  Update `upsertByPeriod`'s ON CONFLICT clause to include
  `updated_at = now()` in the SET — belt-and-suspenders if the
  trigger isn't in place during deploy window.
- **Текущий impact**: zero before pilot. Stage 11 dashboard
  shows the latest row's `created_at`; until reconcile is
  re-run manually for the same day, that timestamp is exact.

## #36 `billing_reconciliation` index strategy good for ~10k rows

- **Now**: Stage 9 C2 relies on the implicit B-tree from
  `UNIQUE(period_date)` for both lookup patterns:
  `findByPeriodDate` (exact match) and `latestN` (`ORDER BY
  period_date DESC LIMIT N`). Both queries are <1ms at MVP
  scale. ASC vs DESC index direction is irrelevant for
  `LIMIT N` on a small table; Postgres can scan backward.
- **Trigger** (concrete — any one):
  - Row count > 10k (would be ~27 years of data at 1 row/day;
    will only happen if reconciliation cadence increases or
    multiple providers add their own per-day rows).
  - `latestN(n)` p95 latency > 100ms (measure via
    `pg_stat_statements` filtered on `fingerprint LIKE
    '%billing_reconciliation%'`).
  - New query pattern lands that filters by
    `drift_level = 'critical'` for alert dashboards —
    full-table scan once row count is non-trivial.
- **Plan**:
  1. `CREATE INDEX CONCURRENTLY idx_billing_reconciliation_period_desc
     ON billing_reconciliation (period_date DESC);` — explicit
     DESC matches `latestN`'s order, removes the backward-scan
     branch.
  2. `CREATE INDEX CONCURRENTLY idx_billing_reconciliation_drift_critical
     ON billing_reconciliation (period_date DESC)
     WHERE drift_level IN ('significant', 'critical');` —
     partial index for the alert path; tiny since most days are
     silent/moderate.
- **Текущий impact**: zero at projected MVP volume (1 row/day,
  fewer than 100 rows in the first year).

## #37 `details.orphans[]` array unbounded — JSONB scale ceiling

- **Now**: Stage 9 C7's orphan detection writes the LIST of
  orphan fal request_ids into `details.orphans`. At MVP, orphan
  counts are expected to be 0–few-per-day (per #15 the closure
  rule is N≥30 days with zero orphans). But there's no upper
  bound — if fal API or our INSERT path has a systemic failure,
  a single day could see 10k+ orphans, and 10k UUIDs in a single
  JSONB column is suboptimal:
  - JSONB column size approaches 1MB practical limit.
  - GIN index on `details` (TODO #36 path if it lands) becomes
    expensive to maintain.
  - Operator querying for "give me all orphans across the last
    7 days" requires unnesting the JSONB array per row — fine
    at small scale, slow at thousands.
- **Trigger** (concrete):
  - `orphan_count > 1000` on a single `period_date` row.
  - OR `orphan_count > 100` for >3 consecutive `period_date`
    rows (sustained, not a spike).
  - OR a row's `details` JSONB exceeds 100KB (`SELECT
    pg_column_size(details)` check).
- **Plan**: extract orphans into a separate table
  `billing_orphans` with FK to `billing_reconciliation.id`.
  Migration adds the table + backfill query (`INSERT INTO
  billing_orphans SELECT id, jsonb_array_elements_text(orphans)
  ...`). Update `ReconcileFalUsageJob.persist()` to write
  rows there instead of stuffing the array into `details`.
  Keep `orphan_count` on the parent table as the
  dashboard-cheap aggregate.
- **Текущий impact**: zero at projected MVP volume. The closure
  path for TODO #15 is 30 consecutive zero-orphan days — if we
  hit the trigger above instead, that closure is far away and
  this TODO becomes the priority work.

## #38 PromQL recipes for billing reconciliation — docs/observability-recipes.md

- **Now**: `docs/observability-recipes.md` exists (from Stage
  5 closure) with PromQL recipes for queue / rate-limit /
  upload metrics, but Stage 9's new metrics (`worker_pricing_*`,
  `worker_reconcile_*`, `worker_orphan_fal_requests_total`)
  have no documented recipes yet. Stage 11 dashboards will need
  them.
- **Trigger** (concrete):
  - Stage 11 starts (Prometheus + Grafana wiring) — recipes
    are the dashboard-source-of-truth.
  - First operator asks "how do I see drift trend for the last
    7 days?" and there's no copy-pasteable query.
  - drift_percent NULL filtering subtlety bites someone (special
    case fal=0 + gateway>0 has NULL drift; aggregating with
    AVG would skew toward non-special-case data unless the
    operator explicitly filters `drift_percent IS NOT NULL`).
- **Plan**: add a Stage 9 section to `docs/observability-recipes.md`:
  - Pricing drift rate per level (`rate(worker_pricing_drift_total{level="..."})[1d]`)
  - Reconcile drift trend (`avg_over_time(billing_reconciliation_drift_percent[7d])`
    — note: served via custom exporter that filters NULL)
  - Orphan rate trend (closes TODO #15 path)
  - Pricing sync outcome ratio (inserted vs updated vs unchanged)
  - **Document the NULL filtering invariant explicitly** —
    `drift_percent IS NULL` means "fal=0 + gateway>0 special
    case"; aggregations over drift must filter NULL or be
    explicit about including them as undefined.
- **Текущий impact**: zero until Stage 11. Operator-facing
  drift visibility lives in raw log lines (`event:
  'pricing_drift_moderate'`) which Sentry / Loki can group
  on; PromQL is the trend-over-time view that comes with
  dashboards.

## #39 `idx_pricing_lookup` relies on lexicographic 'source DESC' ordering

- **Now**: Stage 9 C3 ships `findActive` with
  `ORDER BY source DESC, effective_from DESC LIMIT 1` and a
  matching index. Read-preference (manual > auto) works because
  Postgres compares text lexicographically and `'manual' >
  'auto'` alphabetically. The whole side-channel design hinges
  on this one alphabetic coincidence.
- **Trigger** (concrete):
  - PR proposes adding a third source value (e.g. `'imported'`,
    `'overlay'`, `'system'`) to the schema enum.
  - Operator audit asks "what's the order resolution if we add
    a fourth source?"
  - Any time the `text({ enum: [...] })` declaration in
    pricing.ts grows beyond two values.
- **Plan**: rewrite the index ON expression and the findActive
  ORDER BY to use an explicit CASE expression:
  ```sql
  CREATE INDEX idx_pricing_lookup ON pricing
    (provider, model,
     CASE source WHEN 'manual' THEN 0 WHEN 'auto' THEN 1 ELSE 2 END ASC,
     effective_from DESC);
  ```
  And update findActive's Drizzle orderBy to match. Migration is
  a one-shot drop + recreate of the index. Zero downtime via
  `CREATE INDEX CONCURRENTLY` (if the table grows past where a
  brief AccessExclusiveLock is acceptable, today it's not large
  enough to matter).
- **Defense in place**: the source column JSDoc carries a
  ⚠-marked warning with concrete examples of how third values
  would silently invert priority. A future contributor who
  reads the column definition before adding a value should see
  the trap.
- **Текущий impact**: nil with 2 source values. If a contributor
  ignores the JSDoc and adds a third value via migration, the
  Stage 9 D1 invariant "manual rows always win" breaks
  silently — auto rules from sync would start overriding
  operator manual fixes for any source value that sorts
  alphabetically above `'manual'`.

## #40 fal Pricing/Usage API когда появится — revisit Stage 9 auto-sync design

> **UPDATE 2026-06 — PARTIALLY TRIGGERED (usage/billing side done).**
> fal shipped a structured **billing-events** API
> (`GET api.fal.ai/v1/models/billing-events`, admin-key scoped) that
> returns fal's **exact per-request cost**. Operator verified it live
> 2026-06-01. This is the *usage* half of the original D1 design.
>
> **Implemented (Phase 1):**
> - `FalAccountProvider.fetchBillingEvents` — reads billing-events,
>   nano-USD → USD via Decimal, cursor pagination, admin-key auth.
> - `billing-sync` worker job — every ~5 min pulls exact cost for
>   terminal requests (lag buffer 5 min, abandon after 24 h), writes
>   ClickHouse `request_billing` (ReplacingMergeTree, idempotent),
>   marks `requests.billed_synced_at`. Opt-in via `FAL_ADMIN_API_KEY`.
> - Postgres migration `0005` (`requests.billed_synced_at` + pending
>   partial index); ClickHouse migration `0001_request_billing`.
> - Grafana "Projects — usage & spend": added `actual_spend_usd`
>   (fal-billed) column + an actual-spend-over-time panel.
> - Shapes: `docs/fal-api-notes.md` "UPDATE 2026-06 — billing-events".
>
> **Still parked (this TODO stays open for):**
> - **Pricing-table auto-sync** (`SyncFalPricingJob`, step 4 below):
>   needs a *per-model pricing* API (`{unit, unit_price_usd}`), which
>   STILL does not exist — C4 conclusion holds for pricing. We keep
>   the manual CSV import (`pnpm sync:pricing-from-csv`).
> - **Auto-reconcile + #15 orphan detection** (Phase 2): derive the
>   daily `billing_reconciliation` aggregate from `request_billing`
>   sums and close #15 via a window-sweep — not yet built.
>
> Everything below is the original (pre-trigger) plan, kept for the
> pricing-sync + reconcile work that remains.

- **Now**: Stage 9 C4 real-curl discovery (2026-05-19) confirmed
  fal does NOT publicly expose a structured pricing API or a
  usage-aggregation API at any host or auth scheme. Stage 9
  pivoted to operator-curated manual workflow (CSV import +
  CLI for billing reconciliation). The D1 design that
  envisioned automated `SyncFalPricingJob` + `ReconcileFalUsageJob`
  is parked.

  Detailed discovery record + endpoints probed:
  `docs/fal-api-notes.md` ("Pricing / Usage API" section, Stage
  9 C4 subsection).
  Distillation: `docs/integration-lessons.md` Lesson 5.

- **Trigger** (concrete — any one):
  - fal publishes a programmatic billing / pricing API on
    `api.fal.ai` or any other host. Watch:
      * docs.fal.ai changelog
      * fal.ai/blog
      * developer newsletter (if you're subscribed)
      * GET https://api.fal.ai/openapi.json — currently 404,
        first non-404 response means a real spec is now public
  - fal expands the existing `/v1/models` response to include
    structured pricing fields (currently NONE — only `display_name`,
    `category`, `status`, etc.). Detect via periodic re-curl:
    `curl -H "Authorization: Key $FAL_API_KEY" https://api.fal.ai/v1/models | grep -oE '"[a-z_]*[Pp]ric[a-z_]*"' | sort -u`.
  - A pilot operator gets direct dev-relations contact at fal
    who points us at an internal endpoint not in public docs.
  - fal pivots `fal.ai/api/models[].pricingInfoOverride` from
    free-text markdown to a structured `pricing: { unit:
    'image', price_usd: '0.08' }` shape.

- **Plan when triggered**:
  1. Re-run the discovery probe from Lesson 5 — record the
     actual response shape in `docs/fal-api-notes.md`.
  2. Update ARCHITECTURE.md §8.1 / §8.4 from manual-workflow
     back to automated-cron narrative (the original D1
     content is preserved in git history at commits 81cadac,
     dab4537 — easy to diff).
  3. Implement `FalAccountProvider` (or `FalBillingProvider`
     depending on URL prefix) — separate from `FalQueueProvider`
     per the original D1 decision. Zod schemas with `.passthrough()`.
  4. Implement `SyncFalPricingJob` consuming the new
     provider — diff vs `pricingRepo.findBySource('auto')`,
     4-level drift classify, UPSERT manual rows skipped.
     The existing `Scheduler.scheduleCron` primitive (Stage 9
     C1) consumes the new job via the cron entry shape that
     already ships.
  5. Implement `ReconcileFalUsageJob` consuming the usage
     endpoint — 3-level drift, orphan detection via
     `requestsRepo.findByExternalIds` (Postgres source of
     truth — this method doesn't exist yet; add it). Closes
     the #15 path (N≥30 days of zero orphans → close #15
     entirely).
  6. Replace the manual CLI commands from Stage 9 C5/C7 with
     the automated jobs in worker/di.ts. Keep the CLIs around
     as `pnpm sync:pricing-from-csv` / `pnpm
     reconcile:enter-manual` for emergencies — operator path
     stays usable.

- **What still works from current Stage 9** (when this TODO
  triggers, these survive — no migration needed):
  - `Scheduler.scheduleCron` primitive (C1).
  - `billing_reconciliation` table + repo (C2).
  - `pricing` side-channel PK + `upsertAutoRow` /
    `findBySource` / `lastSyncAt` (C3).
  - Manual operator CLIs (C5 / C7) — kept as escape hatch.
  - `docs/operator-runbook.md` (C6) — updated to "automated
    sync is primary, manual is backup."

- **Текущий impact**: medium — operator burden monthly
  (download invoice, convert CSV, run CLI). Bearable at MVP
  scale (1 pilot project, ~100 models in fal's catalog). Pain
  grows linearly with project count + model churn rate.

## #41 `billing_reconciliation.details.history[]` unbounded growth

- **Now**: Stage 9 C7 ships idempotency-with-history: every
  re-run for the same `period_date` pushes the previous
  snapshot onto `details.history[]`. The array has no upper
  bound. In normal operator workflow (one entry per re-run,
  re-runs are rare — operator fix after fal support ticket)
  this stays small for the lifetime of the row.
- **Trigger** (concrete):
  - Any single `billing_reconciliation` row has
    `jsonb_array_length(details->'history') > 50`. Detect via:
    ```sql
    SELECT period_date, jsonb_array_length(details->'history') AS len
    FROM billing_reconciliation
    WHERE jsonb_array_length(details->'history') > 50
    ORDER BY len DESC LIMIT 10;
    ```
  - OR `pg_column_size(details) > 100 KB` for any row (the
    JSONB is getting too fat for fast index scans).
  - OR an operator-script bug triggers a runaway re-run loop
    (CI accidentally invokes reconcile-enter-manual 100×).
- **Plan**: Two options, decide at trigger time:

  **A. Cap history at last N entries (simplest).** Modify the
  job to truncate `details.history` to the last 10 entries
  before upsert. Older history is lost. Cheap, no schema
  change, audit trail is still good-enough for "what changed
  recently."

  **B. Extract to a separate table (proper audit log).** New
  `billing_reconciliation_history` table with FK to
  `billing_reconciliation.id` + `(period_date, sequence_number)`
  composite key. Reconcile job INSERTs to the new table on
  every re-run, parent row's `details.history` becomes a
  bounded summary or is removed entirely. More invasive
  (migration + repo + job changes) but proper for compliance.

  Lean toward **A** until the trigger fires from a compliance
  requirement (operator needs to "show me every reconcile
  attempt for this day, ever"); then switch to **B**.
- **Pre-emptive guard**: even before the trigger, the existing
  job logic isn't fully protected. A pathological loop could
  insert 10000 entries before anyone notices. Consider a
  defensive `if history.length >= MAX) { logger.error(...);
  truncate }` in C7's processing as a TODO-driven safeguard.
- **Текущий impact**: nil at MVP scale. Operator monthly
  cadence means ~1-2 re-runs per row max; history stays
  under 5 entries even after a year of corrections.

## #42 StatsRepo schema-drift surfaced as ProviderError (502)

- **Now**: `StatsRepo.aggregateByPeriod` wraps both ClickHouse transport
  errors AND Zod schema-validation failures (CH returned an unexpected
  response shape) in `ProviderError`. ProviderError → 502 Bad Gateway via
  the gateway error plugin. Semantically a schema drift is OUR contract
  break (or CH's, but it manifests as an internal data-validation bug),
  not "the upstream provider returned an error" — closer to a 500.
- **Trigger**: first incident where CH adds a column / renames a field in
  the `request_events` SELECT response and the resulting 502 misroutes
  the page in Sentry (provider-incident triage instead of
  internal-error triage).
- **Plan**: option A — new `SchemaDriftError` class (statusCode 500,
  code `SCHEMA_DRIFT`) in `shared/errors/`. Repo throws SchemaDrift
  for Zod failures, ProviderError only for CH client errors. Option B —
  add a discriminator tag (`{cause: parsed.error}` already tells us;
  the error plugin / Sentry sampler can branch on `err.cause instanceof
  z.ZodError`). Option A is cleaner; B is zero-migration.
- **Current impact**: nil — CH schema is frozen and we own the SELECT
  shape end-to-end. Drift would mean somebody manually altered
  `request_events` mid-flight.

## #43 Stats cache thundering-herd: concurrent misses → duplicate CH queries

- **Now**: `StatsService.getStats` has no in-flight dedup. N concurrent
  callers for the same (projectId, period) ALL miss cache, ALL fire the
  CH `aggregateByPeriod` in parallel, then race to SETEX. Per-call cost
  in CH: ~50-200ms over a single project's monthly partition; N
  duplicates ≈ N× that. Acceptable today because typical operator
  pattern is single-user dashboard refresh.
- **Trigger**: high-concurrency dashboard polling (Stage 11 Grafana with
  N panels each calling `/v1/stats/me`, or operator org with M
  simultaneous viewers), CH duplicate-query rate >10% of total
  `/v1/stats/me` traffic, or CH CPU pressure visible in
  `clickhouse_query_duration_seconds` histogram.
- **Plan**: option A — singleflight pattern (one in-flight Promise per
  cache key, others `await`'ing). `Map<key, Promise<StatsResponse>>`
  in the service; promise removed after resolution. Pure JS, no Redis
  primitives. Option B — Redis SETNX lease lock with short TTL (5s);
  miss-path acquires lock or polls. Survives multi-process deployments
  (Stage 12). Option A first; revisit if multi-process Stage 12
  necessitates B.
- **Current impact**: bounded by single-process MVP. Multi-worker
  deployment would multiply duplicates by worker count.

## #44 Pre-commit hook: secret-leak detection on `console.log` adjacency

- **Now**: no mechanical gate catches a local-only debug
  `console.log` that prints a secret-name variable. Lint catches
  `console.log` at commit time, but a debug line removed before
  commit (the common operator pattern) never reaches lint.
  Integration-lessons.md Lesson 10 documents the incident
  (Stage 11 C5 — working-tree `console.log` exposed
  `FAL_API_KEY.slice(0, 10)`).
- **Trigger**: first incident where a debug log of a secret-named
  variable IS committed AND reaches a non-private branch, OR
  Stage 12 deploy preparation (where prod logs become visible to
  more eyes than dev).
- **Plan**:
  - Add husky + lint-staged.
  - Pre-commit grep rule:
    `\bconsole\.(log|error|warn|info|debug)\s*\([^)]*\b(KEY|SECRET|TOKEN|PASSWORD|API_KEY|DSN|JWT|BEARER)`
    (case-insensitive). Match in staged diffs only (lint-staged
    handles the scope).
  - Block commit on match; output the offending line + file with
    a hint to use `logger.debug` instead. Allow override via
    `--no-verify` for explicit intentional commits (rare, e.g.
    redacting via masking helper), but log the override locally
    so it shows up in retrospect.
  - Optional secondary rule: any new `console.*` in a PR
    triggers a friendly review comment via GitHub Actions.
- **Current impact**: nil at MVP — the recovered incident was
  caught at review (Lesson 10), not in production. Risk grows
  as the team / open-source surface expands.

## #45 Zero-downtime rolling deploy — migrate from simple recreate

- **Now**: Stage 12 ships `simple recreate` deploy mechanics — the
  CI/CD ssh-runs `docker compose pull && docker compose up -d`
  which recreates the gateway container in place. Window of 5-10
  seconds where the old process is down and the new one isn't
  listening yet → in-flight requests during that window see
  `connection refused` / 502 from Caddy. Pilot scale (Cleaner Pro
  + a couple of mobile apps, mostly background submit/poll, low
  RPS) tolerates this; the mobile clients retry the queue calls
  transparently, and a stale poll just lands on the next tick.
  Worker is `replicas: 1` by design (singleton scheduler) so its
  short downtime during deploy is unavoidable AND acceptable
  (back-pressure-tolerant — next scheduler tick picks up where
  the previous one left off).
- **Trigger**: any of the following crosses the threshold:
  - Synchronous /v1/queue/submit traffic exceeds ~5 RPS sustained
    (a deploy window then drops ~50+ requests, customer-visible).
  - First operator-driven mid-day deploy that lands during pilot
    traffic. The pilot's "deploy on Sunday morning" cadence
    masks the cost today.
  - First customer complaint about 502 spikes correlated with
    git push timestamps.
  - Stage 13 pilot graduates to >1 paying customer where SLA
    matters more than convenience.
- **Plan**: migrate to Caddy load-balanced rolling restart.
  Two compose shapes are viable; the §13.3 narrative pins (b),
  the deploy script is what changes:
  - Pick ONE of the following replica wire-ups (decide as part
    of the rolling-deploy commit):
    - (a) **Named services**: `gateway1:` and `gateway2:` as
      separate compose services with explicit container_names.
      Caddy `reverse_proxy gateway1:3000 gateway2:3000`. Explicit
      distinct hostnames so the rolling-deploy script can stop
      ONE while the other keeps serving.
    - (b) **Replicas with Compose DNS** (matches §13.3 narrative):
      remove dev compose's `container_name: ai-gateway-gateway`
      (it forbids replica count > 1); use Compose's per-service
      DNS that round-robins across container IPs. Caddy stays at
      `reverse_proxy gateway:3000`. Deploy script uses
      `docker compose up -d --scale gateway=2 --no-recreate`
      patterns to surgically replace one container at a time.
      Requires `docker compose exec` / container-ID tracking
      rather than service-name lookups.
  - Production compose overlay bumps gateway to two replicas
    (~250 MB RAM extra on a CPX31 8 GB box — noise).
  - Caddy already has `health_uri /health` + `health_interval 5s`
    (shipped in C1) — active health checks pull the unhealthy
    container out of rotation within seconds either way.
  - New deploy script `ops/scripts/rolling-deploy.sh` (estimated
    50-80 lines bash depending on the shape picked): pull image,
    stop one replica, wait for Caddy to see the survivor as
    sole-serving via /health, start the new version, poll
    /health, repeat. Worker still recreates in place (its
    singleton constraint doesn't change).
  - CI/CD step changes from `deploy.sh` to `rolling-deploy.sh`.
    Database migrations still run in a separate pre-deploy step
    (already true today).
  - Smoke test: deploy a known-bad-version (e.g. one that prints
    a startup error before binding the port) and assert that
    Caddy stays on the healthy replica. Catches the "rolling
    restart accidentally takes both down" bug class.
- **Current impact**: 5-10s of 5xx burst per deploy. At
  Stage 12 pilot cadence (one deploy / few days, off-hours)
  this is operationally invisible — the cost-of-fix > cost-of-
  current-state until traffic grows or SLA tightens.

## #46 [DONE C4] ClickHouse backup strategy — picked (a) `BACKUP TO S3` direct

- **Now**: Stage 12 D1.1 narrows §13.7 + `docs/server-setup.md §11.4`
  to "pick one" but does NOT pick. C4 in §14 Stage 12 ships the
  choice. The original D1 draft mixed both approaches incoherently
  (`BACKUP DATABASE … TO Disk('backups', …)` THEN `rclone copy`
  the same artifact to B2 — which would only work if the disk is a
  local one, AND wastes a copy if it's actually an S3-typed disk).
- **Trigger**: C4 in Stage 12 (already on the checklist). This
  TODO exists only so the deferral has a stable handle — drop it
  once C4 closes.
- **Plan**: pick ONE in C4's first commit, with the rationale
  recorded in §13.7:
  - **(a) `BACKUP TO S3(...)` direct**: CH writes straight to B2 via
    a configured S3 endpoint in the BACKUP statement. No rclone, no
    `/var/lib/clickhouse/backups/` staging. Failure mode is harder
    to debug (network issues happen inside CH's BACKUP execution).
  - **(b) `clickhouse-backup` CLI**: separate process dumps to local
    disk, then uploads. Two phases means clearer error attribution
    (dump succeeded / upload failed are distinct exit codes). Extra
    disk space needed (~size of the table).
  - **(c) Native `BACKUP TO Disk('backups', …)` + rclone**: only
    works if `backups` is a local disk (not S3-typed). Extra copy
    cost but simplest reasoning model.
  - Recommendation absent further investigation: (b) — separation
    of concerns matches Stage 11's pattern of distinct emit + flush
    paths, and `clickhouse-backup` is maintained well enough that
    pulling it as a sidecar is low-risk.
- **Current impact**: zero pre-pilot (no backups running). Becomes
  blocking when C4 lands.
- **Resolution (Stage 12 C4)**: picked **(a) `BACKUP TO S3` direct**
  rather than the original recommendation (b). Two reasons changed
  the call:
  - At pilot scale (~2 GB/mo CH growth), the "clearer error
    attribution" benefit of (b) is theoretical — both dump and
    upload land in the same operator's debugging session anyway.
  - The "single failure surface" of (a) ALSO simplifies
    operational reasoning. CH server logs are the canonical place
    to look on backup failure, no separate `clickhouse-backup`
    process to track.
  Shipped in `ops/scripts/backup-ch.sh`. Heredoc-piped query keeps
  B2 credentials off `ps aux`. §13.7 documents the rationale.

## #47 Cloudflare orange-cloud proxy + origin-cert + Real IP

- **Now**: `docs/server-setup.md §4` documents Cloudflare DNS-only
  (grey cloud) as path 4B. Orange-cloud (proxy mode with Cloudflare
  TLS termination) is deferred — would require origin cert + Real
  IP restoration (`CF-Connecting-IP` header instead of remote_addr)
  + a different Caddyfile shape (no auto-LE for the public hostname,
  since Cloudflare already terminates TLS).
- **Trigger**: any of
  - Sustained inbound traffic with credential-stuffing or
    submit-flood pattern that bypasses our rate limiter (the rate
    limiter is per-project, so a malicious project key would still
    eat budget).
  - Operator complaint about latency from geographically distant
    pilot users where Cloudflare edge caching of public endpoints
    (only `/health`) would visibly help.
  - First DDoS / volumetric attack attempt.
- **Plan**:
  - Switch Cloudflare records from grey to orange cloud.
  - Generate Cloudflare Origin Certificate, install in Caddy as
    static cert (no auto-LE for the public hostname).
  - Add a Fastify plugin to trust `CF-Connecting-IP` header from
    Cloudflare IP ranges only (require the source IP to be in
    Cloudflare's published list, otherwise ignore the header to
    prevent spoofing).
  - Update rate-limit + auth plugins to read the resolved IP from
    the trusted header.
- **Current impact**: nil at pilot scale. Inbound traffic is
  bounded by the pilot's mobile clients + a couple of backend
  callers; DDoS surface is small.

## #48 `deploy.sh` re-exec after `git reset` to avoid bash script-rewrite footgun

- **Now**: `ops/scripts/deploy.sh` step 3 runs `git reset --hard
  origin/main` while bash is itself executing the script from
  the same file. Bash reads scripts via `lseek` on the file
  descriptor; if a deploy changes `deploy.sh` itself (line-count
  or content), bash's next read returns bytes from the NEW file
  at the OLD offset — silent corruption, unpredictable behavior.
  Standard bash footgun (BashFAQ/096). Caught in Stage 12 C1
  review pass 3 (H-2).
- **Trigger**: any deploy that modifies `ops/scripts/deploy.sh`.
  Discovered probabilistically: most deploys don't touch the
  script, so the bug surfaces only when refactoring the script
  itself.
- **Plan**: re-exec the script after `git reset` so bash reloads
  it from the new file:
  ```bash
  git fetch origin main
  NEW_SHA=$(git rev-parse origin/main)
  if [[ "$(git rev-parse HEAD)" != "$NEW_SHA" ]]; then
    git reset --hard "$NEW_SHA"
    exec "$0" "$@"   # reload the new script + re-run with same args
  fi
  ```
  Single re-exec; cheap; the second invocation skips the `if` and
  proceeds normally.
- **Current impact**: nil under simple-recreate cadence (deploys
  rarely touch the script). Becomes loud the first time someone
  changes deploy.sh itself.

## #49 Manual operator-push deploy (build-on-server, no GitHub/ghcr)

- **Now**: the only wired deploy path is push-to-`main` → GitHub
  Actions (`deploy.yml`) builds a multi-arch image → pushes to
  `ghcr.io` → ssh to the host → `deploy.sh` runs `git reset --hard
  origin/main` + `docker compose pull` (the ghcr image). So both the
  source AND the image route through GitHub. Fine for the trunk-based
  default, but couples every deploy to GitHub + ghcr availability +
  CI minutes.
- **Trigger**: operator wants to deploy WITHOUT GitHub in the loop —
  push their local tree straight to the box and have it build there.
  Reasons: full control over deploy timing (decoupled from merge),
  a GitHub/ghcr outage, no-CI-minutes / air-gapped preference, or
  iterating on the host before a change is merge-ready.
- **Plan** (two flavors, additive — do NOT remove the GitHub path):
  - **A. Manual trigger, same GitHub source (smallest):** add
    `workflow_dispatch:` to `deploy.yml` (operator clicks "Run
    workflow"), OR just ssh in and run `./ops/scripts/deploy.sh`
    yourself — it's already the same script CI runs. Still pulls
    source/image from GitHub/ghcr; only the *trigger* is manual.
  - **B. Operator git-push, build on the host (no GitHub at all):**
    - Bare repo on the host: `git init --bare /opt/ai-gateway.git`
      with a `post-receive` hook that
      `git --work-tree=/opt/ai-gateway --git-dir=/opt/ai-gateway.git
      checkout -f main` then runs a new `ops/scripts/deploy-local.sh`.
    - Operator side: `git remote add prod
      deploy@<host>:/opt/ai-gateway.git` then `git push prod main`.
    - `deploy-local.sh` = `deploy.sh` MINUS the `git fetch/reset
      origin/main` (code arrives via the push) and with `docker
      compose build` instead of `compose pull` (build the image on
      the host from the pushed source). Keep the `.env` precondition,
      `migrate:all`-before-restart, `up -d`, and the health-retry
      loop unchanged.
    - Rollback: `git push prod <old-sha>:main` (or checkout the old
      sha on the host + rebuild) — no ghcr image history to pull from.
  - **Tradeoffs of B**: the build runs on the (small) VPS → slower +
    needs build RAM/deps in the image stage; single-arch (host arch
    only — fine for one box); no ghcr image registry for audit/
    rollback. In exchange: zero GitHub/ghcr dependency and the
    operator owns deploy timing end-to-end.
  - **Unchanged either way**: prod overlay, Caddy, `.env` contract,
    migrate-before-restart, simple-recreate (decision H).
- **Current impact**: nil — push-to-main covers the pilot. This is an
  opt-in alternative; `docs/server-setup.md §15` points here.

## #50 [PARTIAL] request_events producer — upload route remaining

- **Done**: the gateway route (`QueueService.getStatus`) AND the
  **worker sweeper** (`PollStaleJobsJob`) now emit a `RequestEvent` on
  terminal transitions via the shared `emitTerminalMetricsIfFirst` +
  `statsEvent` (`StaleRequest` projection gained `model` /
  `project_name` / `external_id`; worker DI wires `PricingService` +
  `StatsBuffer`). So abandoned requests a client never polls to
  completion ARE now recorded (ancient-timeout rows → `is_unpriced`,
  which is correct).
- **Remaining**: the **upload route** (`POST /v1/images/upload`) emits
  `gateway_upload_total` but no `RequestEvent`, so uploads don't appear
  per-project in ClickHouse `request_events`. Cost is moot (fal storage
  is free, §8.4) but request counts would be nice.
- **Trigger**: operator wants uploads in the per-project usage view.
- **Plan**: emit a `RequestEvent` (endpoint `/v1/images/upload`,
  `is_unpriced`) from the upload route on success/failure — the route
  already has a `MetricsRecorder`; add a `StatsBuffer` to its options +
  the gateway DI wiring.
- **Current impact**: nil for queue traffic (route + sweeper cover it).
  Only uploads are missing from the ClickHouse per-project view.

## #51 [OPEN] Pika — verify the live API before widening usage

Everything about Pika in `docs/pika-api-notes.md` was derived from its
OpenAPI document and public catalog. These items were **never exercised
against the live API with a real key** and each one changes scope if the
answer is unfavourable:

- **Is `api.dev.pika.art` production?** It is the ONLY server the document
  declares, the host is named `dev`, `info.version` is `"1.0.0"` and there
  is no versioning or deprecation policy anywhere. Ask Pika for a prod
  host + SLA. `PIKA_BASE_URL` exists so the answer needs no code change.
- ~~**Does Pika fetch a fal-storage URL?**~~ **RESOLVED 2026-09-01 — yes.**
  An image uploaded through our own `/v1/images/upload` (fal storage,
  `https://v3b.fal.media/…`) was fetched and generated from by
  `x-ai/grok-imagine-image/image-to-image`. No `PikaStorageProvider` is
  needed for images. STILL OPEN: our upload route is image-only, so the
  ~60 endpoints needing audio or video inputs stay unreachable until it
  grows those types (or `POST /v1/media/uploads` lands).
- ~~**`/billing` auth.**~~ **RESOLVED 2026-09-01 — the spec's prose is
  wrong.** `GET /billing/balance` and `GET /billing/spend/daily` both
  return 200 with a plain `X-API-Key`; only `Authorization: Bearer` is
  rejected there (401). Automated aggregate reconciliation for pika IS
  feasible, and `/billing/spend/daily` returns per-date/key/model rows
  with `amount_micro_usd`. Still worth building: it would be the only
  orphan backstop, since Pika has no job-list endpoint (see #15).
- ~~**`Idempotency-Key`.**~~ **RESOLVED 2026-09-01 — the header works under
  exactly that name**, despite being undeclared in the document. Two
  identical submits sharing a key returned the SAME job id and cost ONE
  charge. We still do not send it: submit is un-retried anyway, and
  exposing it would be misleading until the write path is reordered
  (provider-call-before-INSERT plus no UNIQUE on `external_id` means a
  client retry still creates a second row for the same replayed job).
  This is the one genuine capability pika has that fal does not.
- **Asset URL lifetime.** `MediaAsset` has no expiry field, and none is
  documented. 2026-09-01: an output `.wav` on `cdn.pika.art` still served
  HTTP 200 with full content ~1 hour after generation. Longer horizons
  (a day, a week) remain untested — relevant because we store nothing and
  hand the URL straight to the client.
- **Output shape is looser than the schema implies.** The one live job
  returned a flat `{"url": "…"}` from `/content`, not the `MediaAsset`
  shape with a `media_type` discriminator. Do not assume
  `output.media_type` exists on every route.
- **Watermark defaults.** Five watermark fields exist across the request
  schemas; no default was checked. Product-visible, per model.
- **The `bytedance/seedance-*/reference-to-video` price anomaly** — the
  public comparison shows Pika ~50× fal on the `video_output_token` unit,
  almost certainly a unit-normalisation artifact. Do not wire those
  endpoints without checking a real `POST /catalog/apis/{id}/quote`.

- **Current impact**: Pika is opt-in (`PIKA_API_KEY` unset ⇒ 400 naming the
  enabled providers), so nil until someone enables it.
- **Verified end to end 2026-09-01** on a local stack against the live API
  (one 200 micro-USD job): submit → poll → result, charge captured on the
  terminal poll, settled into ClickHouse `request_billing` by
  `pika-billing-settle`, and cross-checked four ways (quote, our stored
  charge, the balance delta, `/billing/spend/daily`). See
  `docs/pika-api-notes.md`. What remains unverified is the list above.

## #52 [OPEN] Spend controls — there are none

Raised during the Pika integration and **explicitly accepted by the repo
owner** as a known exposure, not an oversight.

- `projects` carries exactly one throttle: `rate_limit_rpm` (default 60).
  There is no spend cap, no per-project provider allowlist, and `api_keys`
  has no scopes — so a key cannot be issued for fal-but-not-pika.
- Pika has **no cancel endpoint** (verified: zero DELETE operations, zero
  cancel paths), so an in-flight burst cannot be stopped by the client, an
  operator, or a deploy.
- 60 rpm of fal image generation is a rounding error; 60 rpm of video
  generation is five figures an hour.
- The only kill switch is unsetting `PIKA_API_KEY` + restarting.
- **Plan when this bites**: a `projects.spend_cap_usd_daily` column checked
  against the ClickHouse per-project aggregate at submit time, plus
  per-key provider scopes. Cheapest useful first step is an alert on
  per-project daily spend crossing a threshold — the data is already in
  `request_billing`.
- **Current impact**: real but bounded by Pika being opt-in and unset.

## #53 [OPEN] Test files are not type-checked at all

Surfaced while adding Pika coverage, pre-existing and unrelated to it.

- `packages/core/tsconfig.json` and `packages/gateway/tsconfig.json` both
  carry `"exclude": [..., "**/*.test.ts"]`, so `pnpm typecheck` — one third
  of the CLAUDE.md §15 gate — never looks at a single test file. Vitest runs
  them through esbuild, which strips types without checking them.
- Consequence: a test can import a symbol that does not exist and still go
  green. Real example found today: `packages/gateway/src/routes/queue/{status,result}.test.ts`
  import `AuthenticatedContext` from `@ai-gateway/shared`, but it lives in
  `packages/core/src/auth/types.ts` and is not re-exported from shared.
  Incomplete repo fakes compile for the same reason.
- **Do not just flip the exclude.** `tsc -p tsconfig.base.json` currently
  reports a wall of pre-existing errors in test files, starting with a
  missing `@types/ioredis-mock` and several fixtures that predate columns
  added since (e.g. `projects.fal_admin_key`).
- **Plan**: add a separate `tsconfig.test.json` that includes `**/*.test.ts`,
  fix the backlog under it, then add `typecheck:tests` to the gate. Doing it
  as a second config keeps the build tsconfig (and therefore the shipped
  output) untouched.
- **Current impact**: low but real — the safety net has a hole exactly where
  we lean on it hardest, and it silently widens as more tests are added.

## #54 [OPEN] Admin credential is a single env var with no revocation

`ADMIN_API_KEY` (added with `GET /v1/admin/usage`, ARCHITECTURE.md §6.8) is
the first credential in this system that is NOT scoped to one project: it
reads every tenant's usage and spend.

What it has today: constant-time comparison, a minimum length enforced at
boot, a separate header (`X-Admin-Key`) so it cannot be confused with a
tenant bearer token, its own Fastify scope so the tenant auth hook is not
merely bypassed but absent, opt-in mounting (unset ⇒ 404), and an
`event: "admin_read"` log line per accepted call.

What it does NOT have:
- **No revocation.** Rotation is an env edit plus a container recreate.
  There is no `revoked_at`, so a leaked key stays valid until someone
  notices and redeploys.
- **No expiry**, and no way to hand a time-boxed credential to a contractor.
- **One holder.** Two consumers must share the same secret, so rotating for
  one rotates for both, and the audit log cannot tell them apart.
- **No usage tracking of its own.** The `admin_read` log is the entire
  forensic record; log retention is the compose `logging` config.

- **Trigger**: a second consumer needs access, a key is suspected leaked, or
  someone asks for a time-boxed credential.
- **Plan**: an `admin_keys` table mirroring `api_keys` (sha256 hash,
  prefix, label, `created_at`, `last_used_at`, `revoked_at`), verified by a
  service the way `ApiKeyService` verifies tenant keys, with the env var kept
  as a bootstrap fallback. That also fixes the related gap that
  `api_keys.last_used_at` is written by nothing outside its own test, so
  neither credential type currently has real usage forensics.
- **Current impact**: low while there is exactly one internal consumer and
  the key is opt-in — but the blast radius is every tenant's spend data, so
  this should not sit open indefinitely.
