import { ValidationError } from '@ai-gateway/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type ClickHouseConnection,
  connectTestClickHouse,
  truncateAllClickHouseTables,
} from '../clickhouse/index.js';
import { type UsageRepo, createUsageRepo } from './usage-repo.js';

const CLICKHOUSE_TEST_URL = process.env.CLICKHOUSE_TEST_URL;

/**
 * Integration tests for UsageRepo against the real test ClickHouse.
 *
 * Rows go in via raw CH INSERT with controlled `ts` / `billed_ts` /
 * `synced_at` values so the half-open UTC window, the status filter,
 * the "all projects" path, the ReplacingMergeTree dedup behind FINAL
 * and the no-JOIN invariant are all exercised against real SQL rather
 * than a mock.
 *
 * Skipped when CLICKHOUSE_TEST_URL isn't set.
 */

const PROJECT_A = 'aaaaaaaa-aaaa-1aaa-aaaa-aaaaaaaaaaaa';
const PROJECT_B = 'bbbbbbbb-bbbb-1bbb-bbbb-bbbbbbbbbbbb';

/** `2026-05-18T00:00:00Z` → `2026-05-18 00:00:00.000` for CH DateTime64(3). */
function chTs(iso: string): string {
  return iso.replace('T', ' ').replace(/Z$/, '');
}

interface EventOverrides {
  ts: string;
  project_id?: string;
  project_name?: string;
  provider?: string;
  model?: string;
  endpoint?: string;
  status?: 'completed' | 'failed' | 'timeout' | 'queued' | 'in_progress';
  /** Use `'cost_usd' in overrides` semantic — explicit null distinct from omitted. */
  cost_usd?: string | null;
  is_unpriced?: number;
  input_tokens?: number;
  output_tokens?: number;
  fal_request_id?: string;
}

function buildEventRow(overrides: EventOverrides): Record<string, unknown> {
  const costUsd: string | null = 'cost_usd' in overrides ? (overrides.cost_usd ?? null) : '0.025';
  return {
    ts: chTs(overrides.ts),
    project_id: overrides.project_id ?? PROJECT_A,
    project_name: overrides.project_name ?? 'test-project',
    provider: overrides.provider ?? 'fal',
    model: overrides.model ?? 'fal-ai/flux/dev',
    endpoint: overrides.endpoint ?? '/v1/queue/submit',
    status: overrides.status ?? 'completed',
    http_status: 200,
    latency_ms: 1500,
    request_bytes: 0,
    response_bytes: 0,
    num_images_input: 0,
    num_images_output: 1,
    input_tokens: overrides.input_tokens ?? 0,
    output_tokens: overrides.output_tokens ?? 0,
    cost_usd: costUsd,
    cost_unit: 'image',
    is_unpriced: overrides.is_unpriced ?? (costUsd === null ? 1 : 0),
    auth_source: 'api_key',
    fal_request_id: overrides.fal_request_id ?? `fal-req-${Math.random().toString(36).slice(2)}`,
    error_code: '',
    error_message: '',
  };
}

async function insertEvents(ch: ClickHouseConnection, rows: EventOverrides[]): Promise<void> {
  if (rows.length === 0) return;
  await ch.client.insert({
    table: 'request_events',
    values: rows.map(buildEventRow),
    format: 'JSONEachRow',
  });
}

interface ChargeOverrides {
  /** When the PROVIDER recorded the charge — the column the window filters on. */
  billed_ts: string;
  project_id?: string;
  fal_request_id?: string;
  /** `request_billing.endpoint` holds the MODEL id; the repo aliases it to `model`. */
  endpoint?: string;
  provider?: string;
  fal_cost_usd?: string;
  /** ReplacingMergeTree version. Omitted → CH DEFAULT now64(3). */
  synced_at?: string;
}

function buildChargeRow(overrides: ChargeOverrides): Record<string, unknown> {
  const row: Record<string, unknown> = {
    fal_request_id: overrides.fal_request_id ?? `fal-req-${Math.random().toString(36).slice(2)}`,
    project_id: overrides.project_id ?? PROJECT_A,
    project_name: 'test-project',
    endpoint: overrides.endpoint ?? 'fal-ai/flux/dev',
    provider: overrides.provider ?? 'fal',
    charge_source: 'fal_billing_events',
    fal_cost_usd: overrides.fal_cost_usd ?? '0.025000000',
    output_units: null,
    unit_price: null,
    percent_discount: null,
    billed_ts: chTs(overrides.billed_ts),
  };
  if (overrides.synced_at !== undefined) row.synced_at = chTs(overrides.synced_at);
  return row;
}

async function insertCharges(ch: ClickHouseConnection, rows: ChargeOverrides[]): Promise<void> {
  if (rows.length === 0) return;
  await ch.client.insert({
    table: 'request_billing',
    values: rows.map(buildChargeRow),
    format: 'JSONEachRow',
  });
}

const WINDOW = {
  startDate: new Date('2026-05-18T00:00:00.000Z'),
  endDate: new Date('2026-05-19T00:00:00.000Z'),
} as const;

const INSIDE = '2026-05-18T12:00:00.000Z';

describe.skipIf(!CLICKHOUSE_TEST_URL)('UsageRepo (integration)', () => {
  let ch: ClickHouseConnection;
  let repo: UsageRepo;

  beforeAll(() => {
    ch = connectTestClickHouse();
    repo = createUsageRepo({ clickhouse: ch.client });
  });

  afterAll(async () => {
    await ch.close();
  });

  beforeEach(async () => {
    await truncateAllClickHouseTables(ch);
  });

  describe('aggregateEvents', () => {
    it('returns [] for an empty window — does NOT throw', async () => {
      const rows = await repo.aggregateEvents({ ...WINDOW });
      expect(rows).toEqual([]);
    });

    it('groups by (project_id, provider, model) and counts completed/failed/timeout', async () => {
      await insertEvents(ch, [
        { ts: INSIDE, model: 'fal-ai/flux/dev', status: 'completed' },
        { ts: INSIDE, model: 'fal-ai/flux/dev', status: 'completed' },
        { ts: INSIDE, model: 'fal-ai/flux/dev', status: 'failed' },
        { ts: INSIDE, model: 'fal-ai/flux/dev', status: 'timeout' },
        { ts: INSIDE, model: 'fal-ai/flux/schnell', status: 'completed' },
        // Same model string, DIFFERENT provider — must not merge with the above.
        { ts: INSIDE, provider: 'pika', model: 'fal-ai/flux/schnell', status: 'completed' },
      ]);

      const rows = await repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW });

      expect(rows).toHaveLength(3);
      const flux = rows.find((r) => r.provider === 'fal' && r.model === 'fal-ai/flux/dev');
      expect(flux).toMatchObject({
        project_id: PROJECT_A,
        project_name: 'test-project',
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        request_count: 4,
        completed_count: 2,
        failed_count: 1,
        timeout_count: 1,
      });
      const falSchnell = rows.find(
        (r) => r.provider === 'fal' && r.model === 'fal-ai/flux/schnell',
      );
      expect(falSchnell?.request_count).toBe(1);
      const pikaSchnell = rows.find((r) => r.provider === 'pika');
      expect(pikaSchnell?.request_count).toBe(1);
    });

    describe('half-open window [startDate, endDate)', () => {
      it('an event exactly at startDate is INCLUDED', async () => {
        await insertEvents(ch, [{ ts: '2026-05-18T00:00:00.000Z' }]);
        const rows = await repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW });
        expect(rows).toHaveLength(1);
        expect(rows[0]?.request_count).toBe(1);
      });

      it('an event exactly at endDate is EXCLUDED', async () => {
        await insertEvents(ch, [{ ts: '2026-05-19T00:00:00.000Z' }]);
        const rows = await repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW });
        expect(rows).toEqual([]);
      });

      it('an event 1ms before startDate is EXCLUDED', async () => {
        await insertEvents(ch, [{ ts: '2026-05-17T23:59:59.999Z' }]);
        const rows = await repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW });
        expect(rows).toEqual([]);
      });
    });

    it('excludes non-terminal statuses (queued / in_progress)', async () => {
      await insertEvents(ch, [
        { ts: INSIDE, status: 'completed' },
        { ts: INSIDE, status: 'queued' },
        { ts: INSIDE, status: 'in_progress' },
      ]);
      const rows = await repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.request_count).toBe(1);
      expect(rows[0]?.completed_count).toBe(1);
    });

    it('projectId filter returns ONLY that project', async () => {
      await insertEvents(ch, [
        { ts: INSIDE, project_id: PROJECT_A, model: 'fal-ai/flux/dev' },
        { ts: INSIDE, project_id: PROJECT_B, model: 'fal-ai/sd' },
      ]);
      const rows = await repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.project_id).toBe(PROJECT_A);
      expect(rows[0]?.model).toBe('fal-ai/flux/dev');
    });

    it('omitting projectId aggregates ALL projects ("one key, all applications")', async () => {
      await insertEvents(ch, [
        { ts: INSIDE, project_id: PROJECT_A, model: 'fal-ai/flux/dev' },
        { ts: INSIDE, project_id: PROJECT_A, model: 'fal-ai/flux/dev' },
        { ts: INSIDE, project_id: PROJECT_B, model: 'fal-ai/sd' },
      ]);
      const rows = await repo.aggregateEvents({ ...WINDOW });
      expect(rows).toHaveLength(2);
      const byProject = new Map(rows.map((r) => [r.project_id, r]));
      expect(byProject.get(PROJECT_A)?.request_count).toBe(2);
      expect(byProject.get(PROJECT_B)?.request_count).toBe(1);
    });

    it('sums cost_usd as an exact decimal string', async () => {
      await insertEvents(ch, [
        { ts: INSIDE, cost_usd: '0.012345' },
        { ts: INSIDE, cost_usd: '0.006789' },
      ]);
      const rows = await repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW });
      // Exact decimal arithmetic — NOT float 0.019133999999999998.
      expect(rows[0]?.table_priced_usd).toBe('0.019134');
    });

    it('excludes NULL cost_usd from the sum, counting it via unpriced_count', async () => {
      await insertEvents(ch, [
        { ts: INSIDE, cost_usd: '0.012345' },
        { ts: INSIDE, cost_usd: null },
        { ts: INSIDE, cost_usd: null },
      ]);
      const rows = await repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW });
      expect(rows[0]?.request_count).toBe(3);
      expect(rows[0]?.table_priced_usd).toBe('0.012345');
      expect(rows[0]?.unpriced_count).toBe(2);
    });

    it("table_priced_usd is '0' — not null — when EVERY event in a group is unpriced", async () => {
      // CH `sum()` over an all-NULL group returns NULL; the repo's
      // `decimalish` transform must hand callers '0' so Decimal.js
      // arithmetic downstream never special-cases it.
      await insertEvents(ch, [
        { ts: INSIDE, cost_usd: null },
        { ts: INSIDE, cost_usd: null },
      ]);
      const rows = await repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW });
      expect(rows[0]?.table_priced_usd).toBe('0');
      expect(rows[0]?.unpriced_count).toBe(2);
    });

    it('sums unpriced_count from is_unpriced independently of cost_usd being NULL', async () => {
      // is_unpriced is its own column: a priced-at-zero row is NOT unpriced.
      await insertEvents(ch, [
        { ts: INSIDE, cost_usd: '0.025', is_unpriced: 0 },
        { ts: INSIDE, cost_usd: '0.000000', is_unpriced: 1 },
        { ts: INSIDE, cost_usd: '0.000000', is_unpriced: 1 },
      ]);
      const rows = await repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW });
      expect(rows[0]?.request_count).toBe(3);
      expect(rows[0]?.unpriced_count).toBe(2);
      expect(rows[0]?.table_priced_usd).toBe('0.025');
    });

    it('sums input_tokens and output_tokens (the Gemini chat path)', async () => {
      await insertEvents(ch, [
        {
          ts: INSIDE,
          provider: 'google',
          model: 'gemini-2.5-flash',
          endpoint: '/v1/chat/completions',
          input_tokens: 1200,
          output_tokens: 340,
          fal_request_id: '',
        },
        {
          ts: INSIDE,
          provider: 'google',
          model: 'gemini-2.5-flash',
          endpoint: '/v1/chat/completions',
          input_tokens: 800,
          output_tokens: 60,
          fal_request_id: '',
        },
      ]);
      const rows = await repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.input_tokens).toBe(2000);
      expect(rows[0]?.output_tokens).toBe(400);
    });

    it('honours limit, keeping the top groups by request_count', async () => {
      await insertEvents(ch, [
        ...Array.from({ length: 5 }, () => ({ ts: INSIDE, model: 'model-1' })),
        ...Array.from({ length: 3 }, () => ({ ts: INSIDE, model: 'model-2' })),
        ...Array.from({ length: 2 }, () => ({ ts: INSIDE, model: 'model-3' })),
        { ts: INSIDE, model: 'model-4' },
      ]);
      const rows = await repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW, limit: 2 });
      expect(rows).toHaveLength(2);
      expect(rows[0]?.model).toBe('model-1');
      expect(rows[0]?.request_count).toBe(5);
      expect(rows[1]?.model).toBe('model-2');
      expect(rows[1]?.request_count).toBe(3);
    });

    it.each([0, -1, 1.5, Number.NaN])('rejects limit=%s with ValidationError', async (bad) => {
      await expect(
        repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW, limit: bad }),
      ).rejects.toThrow(ValidationError);
    });

    it('rejects endDate < startDate with ValidationError', async () => {
      await expect(
        repo.aggregateEvents({
          projectId: PROJECT_A,
          startDate: new Date('2026-05-19T00:00:00.000Z'),
          endDate: new Date('2026-05-18T00:00:00.000Z'),
        }),
      ).rejects.toThrow(ValidationError);
    });

    it('rejects endDate === startDate with ValidationError (empty half-open window)', async () => {
      await expect(
        repo.aggregateEvents({
          projectId: PROJECT_A,
          startDate: new Date('2026-05-18T00:00:00.000Z'),
          endDate: new Date('2026-05-18T00:00:00.000Z'),
        }),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe('aggregateCharges', () => {
    it('returns [] for an empty window — does NOT throw', async () => {
      const rows = await repo.aggregateCharges({ ...WINDOW });
      expect(rows).toEqual([]);
    });

    it('groups by (project_id, provider, endpoint-as-model) and sums fal_cost_usd exactly', async () => {
      await insertCharges(ch, [
        { billed_ts: INSIDE, endpoint: 'fal-ai/flux/dev', fal_cost_usd: '0.123456789' },
        { billed_ts: INSIDE, endpoint: 'fal-ai/flux/dev', fal_cost_usd: '1.100000000' },
        { billed_ts: INSIDE, endpoint: 'fal-ai/flux/schnell', fal_cost_usd: '0.003000000' },
        {
          billed_ts: INSIDE,
          provider: 'pika',
          endpoint: 'pika/pika-2-2/text-to-video',
          fal_cost_usd: '0.450000000',
        },
      ]);

      const rows = await repo.aggregateCharges({ projectId: PROJECT_A, ...WINDOW });

      expect(rows).toHaveLength(3);
      const flux = rows.find((r) => r.model === 'fal-ai/flux/dev');
      expect(flux).toMatchObject({
        project_id: PROJECT_A,
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        charged_count: 2,
        // Exact decimal arithmetic — the endpoint column carries the model id.
        provider_reported_usd: '1.223456789',
      });
      const pika = rows.find((r) => r.provider === 'pika');
      expect(pika).toMatchObject({
        model: 'pika/pika-2-2/text-to-video',
        charged_count: 1,
        provider_reported_usd: '0.45',
      });
    });

    it('filters the window on billed_ts — NOT on the request event ts', async () => {
      // The 23:59 case from the module JSDoc: the request went terminal
      // INSIDE the window, the provider recorded the charge the next day.
      // The charge belongs to the day it was BILLED, so it must not be
      // pulled in by its event's ts (nor by synced_at).
      await insertEvents(ch, [{ ts: '2026-05-18T23:59:00.000Z', fal_request_id: 'late-req' }]);
      await insertCharges(ch, [
        {
          billed_ts: '2026-05-18T23:59:30.000Z', // inside → returned
          fal_request_id: 'in-window-req',
          fal_cost_usd: '0.070000000',
        },
        {
          billed_ts: '2026-05-19T02:00:00.000Z', // outside → not returned
          fal_request_id: 'late-req',
          synced_at: '2026-05-18T12:00:00.000Z', // inside, and irrelevant
          fal_cost_usd: '9.990000000',
        },
      ]);

      const rows = await repo.aggregateCharges({ projectId: PROJECT_A, ...WINDOW });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.charged_count).toBe(1);
      expect(rows[0]?.provider_reported_usd).toBe('0.07');

      // The event itself IS in the window — proving the two sides are
      // filtered on different columns, on purpose.
      const events = await repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW });
      expect(events).toHaveLength(1);
    });

    it('a re-synced charge counts ONCE at its LATEST cost — FINAL dedups the ReplacingMergeTree before any merge', async () => {
      // THE money test. `request_billing` is
      // ReplacingMergeTree(synced_at) ORDER BY (project_id, fal_request_id):
      // a re-sync of the same request lands as a SECOND row and lives
      // alongside the first until a background merge collapses them.
      // Without FINAL this sums to 3.333333333 — the gateway would
      // report a charge that was never made. Two separate INSERTs
      // (two parts), no OPTIMIZE: the dedup must come from the query.
      await insertCharges(ch, [
        {
          billed_ts: INSIDE,
          fal_request_id: 'resynced-req',
          fal_cost_usd: '1.111111111',
          synced_at: '2026-05-18T12:00:00.000Z',
        },
      ]);
      await insertCharges(ch, [
        {
          billed_ts: INSIDE,
          fal_request_id: 'resynced-req',
          fal_cost_usd: '2.222222222',
          synced_at: '2026-05-18T12:05:00.000Z', // later version wins
        },
      ]);

      const rows = await repo.aggregateCharges({ projectId: PROJECT_A, ...WINDOW });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.charged_count).toBe(1);
      expect(rows[0]?.provider_reported_usd).toBe('2.222222222');
      expect(rows[0]?.provider_reported_usd).not.toBe('3.333333333'); // the un-FINAL sum
    });

    it('projectId filter returns ONLY that project', async () => {
      await insertCharges(ch, [
        { billed_ts: INSIDE, project_id: PROJECT_A, fal_cost_usd: '0.100000000' },
        { billed_ts: INSIDE, project_id: PROJECT_B, fal_cost_usd: '0.200000000' },
      ]);
      const rows = await repo.aggregateCharges({ projectId: PROJECT_A, ...WINDOW });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.project_id).toBe(PROJECT_A);
      expect(rows[0]?.provider_reported_usd).toBe('0.1');
    });

    it('omitting projectId aggregates ALL projects', async () => {
      await insertCharges(ch, [
        { billed_ts: INSIDE, project_id: PROJECT_A, fal_cost_usd: '0.100000000' },
        { billed_ts: INSIDE, project_id: PROJECT_A, fal_cost_usd: '0.250000000' },
        { billed_ts: INSIDE, project_id: PROJECT_B, fal_cost_usd: '0.200000000' },
      ]);
      const rows = await repo.aggregateCharges({ ...WINDOW });
      expect(rows).toHaveLength(2);
      const byProject = new Map(rows.map((r) => [r.project_id, r]));
      expect(byProject.get(PROJECT_A)?.charged_count).toBe(2);
      expect(byProject.get(PROJECT_A)?.provider_reported_usd).toBe('0.35');
      expect(byProject.get(PROJECT_B)?.charged_count).toBe(1);
      expect(byProject.get(PROJECT_B)?.provider_reported_usd).toBe('0.2');
    });

    it('honours limit and rejects a bad window with ValidationError', async () => {
      await insertCharges(ch, [
        { billed_ts: INSIDE, endpoint: 'model-1' },
        { billed_ts: INSIDE, endpoint: 'model-2' },
        { billed_ts: INSIDE, endpoint: 'model-3' },
      ]);
      const rows = await repo.aggregateCharges({ projectId: PROJECT_A, ...WINDOW, limit: 2 });
      expect(rows).toHaveLength(2);

      await expect(
        repo.aggregateCharges({ projectId: PROJECT_A, ...WINDOW, limit: 0 }),
      ).rejects.toThrow(ValidationError);
      await expect(
        repo.aggregateCharges({
          projectId: PROJECT_A,
          startDate: new Date('2026-05-19T00:00:00.000Z'),
          endDate: new Date('2026-05-18T00:00:00.000Z'),
        }),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe('no-JOIN invariant (regression)', () => {
    it('counts a provider charge ONCE when its request has TWO request_events rows — a JOIN on fal_request_id would double the money', async () => {
      // This is the real shape `QueueService.emitEmptyResultEvent`
      // produces: a content-blocked generation has a `completed`
      // submit row AND a second `failed` row on '/v1/queue/result'
      // with cost_usd NULL, BOTH carrying the same fal_request_id.
      // fal still billed the job once.
      //
      // If aggregateCharges is ever "simplified" into a LEFT JOIN
      // against request_events on fal_request_id, the single charge
      // fans out across those two event rows and the export reports
      // double the spend. That refactor must fail HERE.
      const SHARED_ID = 'fal-req-content-blocked';
      await insertEvents(ch, [
        {
          ts: INSIDE,
          endpoint: '/v1/queue/submit',
          status: 'completed',
          cost_usd: '0.404000',
          fal_request_id: SHARED_ID,
        },
        {
          ts: INSIDE,
          endpoint: '/v1/queue/result',
          status: 'failed',
          cost_usd: null,
          is_unpriced: 0,
          fal_request_id: SHARED_ID,
        },
      ]);
      await insertCharges(ch, [
        { billed_ts: INSIDE, fal_request_id: SHARED_ID, fal_cost_usd: '0.404000000' },
      ]);

      const charges = await repo.aggregateCharges({ projectId: PROJECT_A, ...WINDOW });
      expect(charges).toHaveLength(1);
      expect(charges[0]?.charged_count).toBe(1);
      expect(charges[0]?.provider_reported_usd).toBe('0.404'); // NOT '0.808'

      // The fan-out source really is there: two event rows, one id.
      const events = await repo.aggregateEvents({ projectId: PROJECT_A, ...WINDOW });
      expect(events).toHaveLength(1);
      expect(events[0]?.request_count).toBe(2);
      expect(events[0]?.completed_count).toBe(1);
      expect(events[0]?.failed_count).toBe(1);
      // Our own figure is carried by the completed row alone.
      expect(events[0]?.table_priced_usd).toBe('0.404');
    });
  });
});
