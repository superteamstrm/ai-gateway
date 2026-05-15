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
