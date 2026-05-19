import { ProviderError, ValidationError, toProjectId } from '@ai-gateway/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type ClickHouseConnection,
  connectTestClickHouse,
  truncateAllClickHouseTables,
} from '../clickhouse/index.js';
import { type StatsRepo, createStatsRepo } from './stats-repo.js';

const CLICKHOUSE_TEST_URL = process.env.CLICKHOUSE_TEST_URL;

/**
 * Integration tests for StatsRepo against the real test
 * ClickHouse. Events are inserted via raw CH INSERT with
 * controlled `ts` values to exercise the half-open UTC window
 * + status filter + project isolation + NULL-cost semantics.
 *
 * Skipped when CLICKHOUSE_TEST_URL isn't set.
 */

interface EventOverrides {
  ts: string;
  project_id?: string;
  /** Use `'cost_usd' in overrides` semantic — explicit null distinct from omitted. */
  cost_usd?: string | null;
  status?: 'completed' | 'failed' | 'timeout' | 'queued' | 'in_progress';
  model?: string;
}

function buildEventRow(overrides: EventOverrides): Record<string, unknown> {
  const costUsd: string | null = 'cost_usd' in overrides ? overrides.cost_usd ?? null : '0.025';
  return {
    ts: overrides.ts.replace('T', ' ').replace(/Z$/, ''),
    project_id: overrides.project_id ?? '11111111-1111-1111-1111-111111111111',
    project_name: 'test',
    provider: 'fal',
    model: overrides.model ?? 'fal-ai/flux/dev',
    endpoint: '/v1/queue/submit',
    status: overrides.status ?? 'completed',
    http_status: 200,
    latency_ms: 1500,
    request_bytes: 0,
    response_bytes: 0,
    num_images_input: 0,
    num_images_output: 1,
    cost_usd: costUsd,
    cost_unit: 'image',
    is_unpriced: costUsd === null ? 1 : 0,
    auth_source: 'jwt',
    fal_request_id: `fal-req-${Math.random().toString(36).slice(2)}`,
    error_code: '',
    error_message: '',
  };
}

async function insertEvents(
  ch: ClickHouseConnection,
  rows: EventOverrides[],
): Promise<void> {
  if (rows.length === 0) return;
  await ch.client.insert({
    table: 'request_events',
    values: rows.map(buildEventRow),
    format: 'JSONEachRow',
  });
}

const PROJECT_A = toProjectId('aaaaaaaa-aaaa-1aaa-aaaa-aaaaaaaaaaaa');
const PROJECT_B = toProjectId('bbbbbbbb-bbbb-1bbb-bbbb-bbbbbbbbbbbb');

describe.skipIf(!CLICKHOUSE_TEST_URL)('StatsRepo (integration)', () => {
  let ch: ClickHouseConnection;
  let repo: StatsRepo;

  beforeAll(() => {
    ch = connectTestClickHouse();
    repo = createStatsRepo({ clickhouse: ch.client });
  });

  afterAll(async () => {
    await ch.close();
  });

  beforeEach(async () => {
    await truncateAllClickHouseTables(ch);
  });

  describe('empty result handling', () => {
    it('returns empty array for empty window — does NOT throw', async () => {
      // No events inserted. The repo MUST return [] cleanly so
      // the StatsService can compute zero totals without a
      // special "no events" branch.
      const rows = await repo.aggregateByPeriod({
        projectId: PROJECT_A,
        startDate: new Date('2026-05-18T00:00:00.000Z'),
        endDate: new Date('2026-05-19T00:00:00.000Z'),
      });
      expect(rows).toEqual([]);
    });
  });

  describe('happy path — aggregation', () => {
    it('groups by (status, model), sums request_count + cost + unpriced', async () => {
      const ts = '2026-05-18T12:00:00.000Z';
      await insertEvents(ch, [
        { ts, project_id: PROJECT_A, model: 'fal-ai/flux/dev', cost_usd: '0.025' },
        { ts, project_id: PROJECT_A, model: 'fal-ai/flux/dev', cost_usd: '0.025' },
        { ts, project_id: PROJECT_A, model: 'fal-ai/flux/dev', cost_usd: '0.025' },
        { ts, project_id: PROJECT_A, model: 'fal-ai/flux/schnell', cost_usd: '0.003' },
      ]);
      const rows = await repo.aggregateByPeriod({
        projectId: PROJECT_A,
        startDate: new Date('2026-05-18T00:00:00.000Z'),
        endDate: new Date('2026-05-19T00:00:00.000Z'),
      });
      // Two distinct (status, model) groups.
      expect(rows).toHaveLength(2);
      const flux = rows.find((r) => r.model === 'fal-ai/flux/dev');
      expect(flux).toMatchObject({
        status: 'completed',
        model: 'fal-ai/flux/dev',
        request_count: 3,
        unpriced_count: 0,
      });
      expect(flux?.total_cost_usd).toMatch(/^0\.0?75/); // ≈ 0.075 with CH formatting
      const schnell = rows.find((r) => r.model === 'fal-ai/flux/schnell');
      expect(schnell?.request_count).toBe(1);
    });

    it('breaks out failed and timeout statuses as separate rows', async () => {
      const ts = '2026-05-18T12:00:00.000Z';
      await insertEvents(ch, [
        { ts, project_id: PROJECT_A, model: 'fal-ai/flux/dev', status: 'completed' },
        { ts, project_id: PROJECT_A, model: 'fal-ai/flux/dev', status: 'failed' },
        { ts, project_id: PROJECT_A, model: 'fal-ai/flux/dev', status: 'failed' },
        { ts, project_id: PROJECT_A, model: 'fal-ai/flux/dev', status: 'timeout' },
      ]);
      const rows = await repo.aggregateByPeriod({
        projectId: PROJECT_A,
        startDate: new Date('2026-05-18T00:00:00.000Z'),
        endDate: new Date('2026-05-19T00:00:00.000Z'),
      });
      const byStatus = new Map(rows.map((r) => [r.status, r.request_count]));
      expect(byStatus.get('completed')).toBe(1);
      expect(byStatus.get('failed')).toBe(2);
      expect(byStatus.get('timeout')).toBe(1);
    });
  });

  describe('NULL cost_usd handling', () => {
    it('excludes NULL from total_cost_usd; counts via unpriced_count', async () => {
      // 1 priced @ $0.025, 2 unpriced (cost_usd NULL).
      const ts = '2026-05-18T12:00:00.000Z';
      await insertEvents(ch, [
        { ts, project_id: PROJECT_A, cost_usd: '0.025' },
        { ts, project_id: PROJECT_A, cost_usd: null },
        { ts, project_id: PROJECT_A, cost_usd: null },
      ]);
      const rows = await repo.aggregateByPeriod({
        projectId: PROJECT_A,
        startDate: new Date('2026-05-18T00:00:00.000Z'),
        endDate: new Date('2026-05-19T00:00:00.000Z'),
      });
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row?.request_count).toBe(3);
      expect(row?.unpriced_count).toBe(2);
      // total_cost_usd only includes the priced one.
      expect(row?.total_cost_usd).toMatch(/^0\.0?25/);
    });

    it('total_cost_usd = "0" when EVERY event in a group is unpriced (CH SUM returns NULL → coerce)', async () => {
      // The CH aggregate `sum(cost_usd)` returns NULL when there
      // are zero non-NULL values. Our Zod transform coerces NULL
      // → "0" so the StatsService doesn't have to special-case.
      const ts = '2026-05-18T12:00:00.000Z';
      await insertEvents(ch, [
        { ts, project_id: PROJECT_A, cost_usd: null },
        { ts, project_id: PROJECT_A, cost_usd: null },
      ]);
      const rows = await repo.aggregateByPeriod({
        projectId: PROJECT_A,
        startDate: new Date('2026-05-18T00:00:00.000Z'),
        endDate: new Date('2026-05-19T00:00:00.000Z'),
      });
      expect(rows[0]?.total_cost_usd).toBe('0');
      expect(rows[0]?.unpriced_count).toBe(2);
    });
  });

  describe('UTC window contract — half-open [startDate, endDate)', () => {
    it('event at startDate is INCLUDED', async () => {
      await insertEvents(ch, [
        {
          ts: '2026-05-18T00:00:00.000Z', // exact start
          project_id: PROJECT_A,
        },
      ]);
      const rows = await repo.aggregateByPeriod({
        projectId: PROJECT_A,
        startDate: new Date('2026-05-18T00:00:00.000Z'),
        endDate: new Date('2026-05-19T00:00:00.000Z'),
      });
      expect(rows[0]?.request_count).toBe(1);
    });

    it('event at endDate is EXCLUDED', async () => {
      await insertEvents(ch, [
        {
          ts: '2026-05-19T00:00:00.000Z', // exact end — next-period
          project_id: PROJECT_A,
        },
      ]);
      const rows = await repo.aggregateByPeriod({
        projectId: PROJECT_A,
        startDate: new Date('2026-05-18T00:00:00.000Z'),
        endDate: new Date('2026-05-19T00:00:00.000Z'),
      });
      expect(rows).toEqual([]);
    });

    it('event 1ms before startDate is EXCLUDED', async () => {
      await insertEvents(ch, [
        {
          ts: '2026-05-17T23:59:59.999Z', // 1ms before window
          project_id: PROJECT_A,
        },
      ]);
      const rows = await repo.aggregateByPeriod({
        projectId: PROJECT_A,
        startDate: new Date('2026-05-18T00:00:00.000Z'),
        endDate: new Date('2026-05-19T00:00:00.000Z'),
      });
      expect(rows).toEqual([]);
    });
  });

  describe('status filter — non-terminal excluded', () => {
    it('queued and in_progress events do NOT appear in stats', async () => {
      const ts = '2026-05-18T12:00:00.000Z';
      await insertEvents(ch, [
        { ts, project_id: PROJECT_A, status: 'completed' },
        { ts, project_id: PROJECT_A, status: 'queued' },
        { ts, project_id: PROJECT_A, status: 'in_progress' },
      ]);
      const rows = await repo.aggregateByPeriod({
        projectId: PROJECT_A,
        startDate: new Date('2026-05-18T00:00:00.000Z'),
        endDate: new Date('2026-05-19T00:00:00.000Z'),
      });
      // Only the completed event landed in stats.
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe('completed');
    });
  });

  describe('project isolation', () => {
    it('cross-project rows are excluded', async () => {
      const ts = '2026-05-18T12:00:00.000Z';
      await insertEvents(ch, [
        { ts, project_id: PROJECT_A, model: 'fal-ai/flux/dev' },
        { ts, project_id: PROJECT_A, model: 'fal-ai/flux/dev' },
        { ts, project_id: PROJECT_B, model: 'fal-ai/sd' },
      ]);
      const rowsA = await repo.aggregateByPeriod({
        projectId: PROJECT_A,
        startDate: new Date('2026-05-18T00:00:00.000Z'),
        endDate: new Date('2026-05-19T00:00:00.000Z'),
      });
      const rowsB = await repo.aggregateByPeriod({
        projectId: PROJECT_B,
        startDate: new Date('2026-05-18T00:00:00.000Z'),
        endDate: new Date('2026-05-19T00:00:00.000Z'),
      });
      // A sees only its own events; B sees only its own.
      expect(rowsA).toHaveLength(1);
      expect(rowsA[0]?.model).toBe('fal-ai/flux/dev');
      expect(rowsA[0]?.request_count).toBe(2);
      expect(rowsB).toHaveLength(1);
      expect(rowsB[0]?.model).toBe('fal-ai/sd');
    });
  });

  describe('partition boundary — 30d query crossing month edge', () => {
    it('correctly aggregates events on either side of toYYYYMM() partition split', async () => {
      // Insert events in April and May; query a window straddling
      // the partition boundary. The repo must hit both partitions
      // transparently (§5.2 monthly partition strategy + ORDER BY
      // (project_id, ts)).
      await insertEvents(ch, [
        { ts: '2026-04-25T12:00:00.000Z', project_id: PROJECT_A }, // April partition
        { ts: '2026-05-05T12:00:00.000Z', project_id: PROJECT_A }, // May partition
      ]);
      const rows = await repo.aggregateByPeriod({
        projectId: PROJECT_A,
        startDate: new Date('2026-04-20T00:00:00.000Z'),
        endDate: new Date('2026-05-10T00:00:00.000Z'),
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.request_count).toBe(2);
    });
  });

  describe('LIMIT cap', () => {
    it('honors the limit parameter (defensive cap at default 1000)', async () => {
      // Insert 5 distinct models, then request limit=2 — expect
      // exactly 2 rows, ORDER BY request_count DESC.
      const ts = '2026-05-18T12:00:00.000Z';
      await insertEvents(ch, [
        // model-1 has 5 events → highest count
        ...Array.from({ length: 5 }, () => ({ ts, project_id: PROJECT_A, model: 'model-1' })),
        ...Array.from({ length: 3 }, () => ({ ts, project_id: PROJECT_A, model: 'model-2' })),
        ...Array.from({ length: 2 }, () => ({ ts, project_id: PROJECT_A, model: 'model-3' })),
        ...Array.from({ length: 1 }, () => ({ ts, project_id: PROJECT_A, model: 'model-4' })),
        ...Array.from({ length: 1 }, () => ({ ts, project_id: PROJECT_A, model: 'model-5' })),
      ]);
      const rows = await repo.aggregateByPeriod({
        projectId: PROJECT_A,
        startDate: new Date('2026-05-18T00:00:00.000Z'),
        endDate: new Date('2026-05-19T00:00:00.000Z'),
        limit: 2,
      });
      expect(rows).toHaveLength(2);
      // Top-2 by request_count: model-1 then model-2.
      expect(rows[0]?.model).toBe('model-1');
      expect(rows[0]?.request_count).toBe(5);
      expect(rows[1]?.model).toBe('model-2');
      expect(rows[1]?.request_count).toBe(3);
    });
  });

  describe('input validation', () => {
    it.each([0, -1, 1.5, Number.NaN])('rejects limit=%s', async (bad) => {
      await expect(
        repo.aggregateByPeriod({
          projectId: PROJECT_A,
          startDate: new Date('2026-05-18T00:00:00.000Z'),
          endDate: new Date('2026-05-19T00:00:00.000Z'),
          limit: bad,
        }),
      ).rejects.toThrow(ValidationError);
    });

    it('rejects endDate <= startDate', async () => {
      await expect(
        repo.aggregateByPeriod({
          projectId: PROJECT_A,
          startDate: new Date('2026-05-19T00:00:00.000Z'),
          endDate: new Date('2026-05-18T00:00:00.000Z'),
        }),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe('outer signal composition', () => {
    it('aborts when the outer request signal fires before the query completes', async () => {
      // Pre-abort the signal; query should reject quickly.
      const ac = new AbortController();
      ac.abort();
      await expect(
        repo.aggregateByPeriod({
          projectId: PROJECT_A,
          startDate: new Date('2026-05-18T00:00:00.000Z'),
          endDate: new Date('2026-05-19T00:00:00.000Z'),
          signal: ac.signal,
        }),
      ).rejects.toThrow(ProviderError);
    });
  });
});
