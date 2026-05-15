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
