import { NotFoundError, ValidationError } from '@ai-gateway/shared';
import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../observability/logger.js';
import type { ProjectIdentity, ProjectsRepo } from '../repositories/projects-repo.js';
import type { UsageChargeRow, UsageEventRow, UsageRepo } from '../repositories/usage-repo.js';
import type { UsageModelEntry, UsageProjectEntry, UsageResponse } from './types.js';
import { UsageService } from './usage-service.js';

/**
 * The invariant these tests exist to protect is one line of arithmetic:
 *
 *   total_usd = table_priced_usd + provider_reported_usd
 *
 * The two components arrive from different mechanisms and never both
 * apply to the same request — synchronous Gemini chat is priced from our
 * CSV into `request_events.cost_usd`, while fal/Pika report their own
 * charge into `request_billing` — so the sum is total spend and a defect
 * here is a wrong invoice, not a wrong pixel.
 *
 * Every money assertion is an EXACT decimal string on purpose. The
 * figures below (0.0002 + 0.0231 = 0.0233) are the ones a float sum gets
 * wrong: JS gives 0.023299999999999998.
 */

const PROJECT_A = '11111111-1111-1111-1111-111111111111';
const PROJECT_B = '22222222-2222-2222-2222-222222222222';
const PROJECT_ORPHAN = '99999999-9999-9999-9999-999999999999';
const AUD_A = 'alpha-app';
const AUD_B = 'beta-app';

const FROM = new Date('2026-05-01T00:00:00.000Z');
const TO = new Date('2026-05-08T00:00:00.000Z');

const MS_PER_DAY = 86_400_000;

type FakeLogger = Logger & {
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
};

function makeLogger(): FakeLogger {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger as unknown as FakeLogger;
}

interface Harness {
  service: UsageService;
  repo: {
    aggregateEvents: ReturnType<typeof vi.fn>;
    aggregateCharges: ReturnType<typeof vi.fn>;
  };
  projects: {
    findIdentityByFirebaseAud: ReturnType<typeof vi.fn>;
    listIdentities: ReturnType<typeof vi.fn>;
  };
  logger: FakeLogger;
}

function makeService(
  opts: {
    identities?: readonly ProjectIdentity[];
    byAud?: ProjectIdentity | null;
    events?: readonly UsageEventRow[];
    charges?: readonly UsageChargeRow[];
  } = {},
): Harness {
  const repo = {
    aggregateEvents: vi.fn().mockResolvedValue(opts.events ?? []),
    aggregateCharges: vi.fn().mockResolvedValue(opts.charges ?? []),
  };
  const projects = {
    findIdentityByFirebaseAud: vi.fn().mockResolvedValue(opts.byAud ?? null),
    listIdentities: vi.fn().mockResolvedValue(opts.identities ?? []),
  };
  const logger = makeLogger();
  const service = new UsageService({
    usageRepo: repo as unknown as UsageRepo,
    projectsRepo: projects as unknown as Pick<
      ProjectsRepo,
      'findIdentityByFirebaseAud' | 'listIdentities'
    >,
    logger,
  });
  return { service, repo, projects, logger };
}

function identity(over: Partial<ProjectIdentity> = {}): ProjectIdentity {
  return {
    id: PROJECT_A,
    name: 'Alpha',
    firebaseAud: AUD_A,
    status: 'active',
    ...over,
  };
}

/** A `request_events` aggregate row — the table-priced (chat) side. */
function eventRow(over: Partial<UsageEventRow> = {}): UsageEventRow {
  return {
    project_id: PROJECT_A,
    project_name: 'Alpha',
    provider: 'google',
    model: 'gemini-2.5-flash',
    request_count: 1,
    completed_count: 1,
    failed_count: 0,
    timeout_count: 0,
    table_priced_usd: '0',
    unpriced_count: 0,
    input_tokens: 0,
    output_tokens: 0,
    ...over,
  };
}

/** A `request_billing` aggregate row — the provider-reported (queue) side. */
function chargeRow(over: Partial<UsageChargeRow> = {}): UsageChargeRow {
  return {
    project_id: PROJECT_A,
    provider: 'fal',
    model: 'fal-ai/flux/dev',
    provider_reported_usd: '0',
    charged_count: 1,
    ...over,
  };
}

function projectOf(res: UsageResponse, projectId: string): UsageProjectEntry {
  const found = res.projects.find((p) => p.project_id === projectId);
  expect(found, `no project entry for ${projectId}`).toBeDefined();
  return found as UsageProjectEntry;
}

function modelOf(entry: UsageProjectEntry, provider: string, model: string): UsageModelEntry {
  const found = entry.by_model.find((m) => m.provider === provider && m.model === model);
  expect(found, `no by_model entry for ${provider}/${model}`).toBeDefined();
  return found as UsageModelEntry;
}

describe('UsageService', () => {
  describe('cost sum — total = table_priced + provider_reported', () => {
    it('a project with BOTH chat (table-priced) and queue (provider-charged) traffic sums exactly', async () => {
      const h = makeService({
        identities: [identity()],
        events: [
          eventRow({
            provider: 'google',
            model: 'gemini-2.5-flash',
            request_count: 3,
            completed_count: 3,
            table_priced_usd: '0.0002',
            input_tokens: 1200,
            output_tokens: 340,
          }),
          eventRow({
            provider: 'google',
            model: 'gemini-2.5-pro',
            request_count: 1,
            completed_count: 1,
            table_priced_usd: '0.0231',
            input_tokens: 90,
            output_tokens: 15,
          }),
        ],
        charges: [
          chargeRow({
            provider: 'fal',
            model: 'fal-ai/flux/dev',
            provider_reported_usd: '0.0975',
            charged_count: 5,
          }),
        ],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });
      const p = projectOf(res, PROJECT_A);

      // Project level. 0.0002 + 0.0231 is 0.023299999999999998 in float.
      expect(p.cost).toEqual({
        table_priced_usd: '0.0233',
        provider_reported_usd: '0.0975',
        total_usd: '0.1208',
      });

      // Per model: the chat side carries a table price and no charge...
      expect(modelOf(p, 'google', 'gemini-2.5-flash')).toEqual({
        provider: 'google',
        model: 'gemini-2.5-flash',
        request_count: 3,
        completed_count: 3,
        failed_count: 0,
        timeout_count: 0,
        input_tokens: 1200,
        output_tokens: 340,
        table_priced_usd: '0.0002',
        provider_reported_usd: '0',
        total_usd: '0.0002',
      });
      expect(modelOf(p, 'google', 'gemini-2.5-pro')).toMatchObject({
        table_priced_usd: '0.0231',
        provider_reported_usd: '0',
        total_usd: '0.0231',
      });
      // ...and the queue side the reverse.
      expect(modelOf(p, 'fal', 'fal-ai/flux/dev')).toMatchObject({
        request_count: 0,
        table_priced_usd: '0',
        provider_reported_usd: '0.0975',
        total_usd: '0.0975',
      });

      // The identity that must hold at every level of the payload.
      expect(res.totals).toEqual(p.cost);
    });

    it('a model priced by BOTH mechanisms adds them into one total_usd', async () => {
      const h = makeService({
        identities: [identity()],
        events: [
          eventRow({
            provider: 'fal',
            model: 'fal-ai/flux/pro',
            request_count: 4,
            table_priced_usd: '0.0100',
          }),
        ],
        charges: [
          chargeRow({
            provider: 'fal',
            model: 'fal-ai/flux/pro',
            provider_reported_usd: '0.2000',
            charged_count: 4,
          }),
        ],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });
      const p = projectOf(res, PROJECT_A);

      expect(modelOf(p, 'fal', 'fal-ai/flux/pro')).toMatchObject({
        table_priced_usd: '0.01',
        provider_reported_usd: '0.2',
        total_usd: '0.21',
      });
      expect(p.cost.total_usd).toBe('0.21');
    });
  });

  describe('merge on (provider, model)', () => {
    it('events-only, charges-only and both produce exactly three entries', async () => {
      const h = makeService({
        identities: [identity()],
        events: [
          eventRow({ provider: 'google', model: 'gemini-2.5-flash', request_count: 9 }),
          eventRow({
            provider: 'fal',
            model: 'fal-ai/flux/pro',
            request_count: 5,
            table_priced_usd: '0.0300',
          }),
        ],
        charges: [
          chargeRow({
            provider: 'fal',
            model: 'fal-ai/flux/dev',
            provider_reported_usd: '0.0400',
            charged_count: 2,
          }),
          chargeRow({
            provider: 'fal',
            model: 'fal-ai/flux/pro',
            provider_reported_usd: '0.0500',
            charged_count: 5,
          }),
        ],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });
      const p = projectOf(res, PROJECT_A);

      expect(p.by_model).toHaveLength(3);
      // The both-case is ONE entry carrying both figures, not two.
      expect(
        p.by_model.filter((m) => m.provider === 'fal' && m.model === 'fal-ai/flux/pro'),
      ).toHaveLength(1);
      expect(modelOf(p, 'fal', 'fal-ai/flux/pro')).toMatchObject({
        request_count: 5,
        table_priced_usd: '0.03',
        provider_reported_usd: '0.05',
        total_usd: '0.08',
      });
      // Events-only keeps a zero charge.
      expect(modelOf(p, 'google', 'gemini-2.5-flash')).toMatchObject({
        request_count: 9,
        provider_reported_usd: '0',
      });
      // Charges-only keeps zero counters — the event fell outside the window.
      expect(modelOf(p, 'fal', 'fal-ai/flux/dev')).toMatchObject({
        request_count: 0,
        completed_count: 0,
        failed_count: 0,
        timeout_count: 0,
        input_tokens: 0,
        output_tokens: 0,
        table_priced_usd: '0',
        provider_reported_usd: '0.04',
        total_usd: '0.04',
      });
    });

    it('the same model name under different providers does NOT merge', async () => {
      const h = makeService({
        identities: [identity()],
        events: [
          eventRow({
            provider: 'fal',
            model: 'kling-v2/text-to-video',
            request_count: 2,
            table_priced_usd: '0.0100',
          }),
        ],
        charges: [
          chargeRow({
            provider: 'pika',
            model: 'kling-v2/text-to-video',
            provider_reported_usd: '0.0700',
            charged_count: 3,
          }),
        ],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });
      const p = projectOf(res, PROJECT_A);

      expect(p.by_model).toHaveLength(2);
      expect(modelOf(p, 'fal', 'kling-v2/text-to-video')).toMatchObject({
        table_priced_usd: '0.01',
        provider_reported_usd: '0',
        total_usd: '0.01',
      });
      expect(modelOf(p, 'pika', 'kling-v2/text-to-video')).toMatchObject({
        table_priced_usd: '0',
        provider_reported_usd: '0.07',
        total_usd: '0.07',
      });
      expect(p.cost.total_usd).toBe('0.08');
    });

    it('by_model is sorted by request_count descending', async () => {
      const h = makeService({
        identities: [identity()],
        events: [
          eventRow({ provider: 'google', model: 'small', request_count: 3 }),
          eventRow({ provider: 'google', model: 'big', request_count: 40 }),
          eventRow({ provider: 'google', model: 'mid', request_count: 7 }),
        ],
        charges: [
          chargeRow({ provider: 'fal', model: 'late-charge', provider_reported_usd: '0.0001' }),
        ],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });
      const p = projectOf(res, PROJECT_A);

      expect(p.by_model.map((m) => m.model)).toEqual(['big', 'mid', 'small', 'late-charge']);
      expect(p.by_model.map((m) => m.request_count)).toEqual([40, 7, 3, 0]);
    });
  });

  describe('multi-project rollup', () => {
    it('grand totals equal the sum of the per-project totals', async () => {
      const h = makeService({
        identities: [
          identity({ id: PROJECT_A, name: 'Alpha', firebaseAud: AUD_A }),
          identity({ id: PROJECT_B, name: 'Beta', firebaseAud: AUD_B, status: 'disabled' }),
        ],
        events: [
          eventRow({ project_id: PROJECT_A, table_priced_usd: '0.0002', request_count: 3 }),
          eventRow({
            project_id: PROJECT_A,
            model: 'gemini-2.5-pro',
            table_priced_usd: '0.0231',
            request_count: 1,
          }),
          eventRow({
            project_id: PROJECT_B,
            project_name: 'Beta',
            table_priced_usd: '0.0069',
            request_count: 2,
          }),
        ],
        charges: [
          chargeRow({ project_id: PROJECT_A, provider_reported_usd: '0.0975', charged_count: 5 }),
          chargeRow({ project_id: PROJECT_B, provider_reported_usd: '0.0025', charged_count: 1 }),
        ],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });

      expect(res.projects).toHaveLength(2);
      const a = projectOf(res, PROJECT_A);
      const b = projectOf(res, PROJECT_B);

      expect(a.cost).toEqual({
        table_priced_usd: '0.0233',
        provider_reported_usd: '0.0975',
        total_usd: '0.1208',
      });
      expect(b.cost).toEqual({
        table_priced_usd: '0.0069',
        provider_reported_usd: '0.0025',
        total_usd: '0.0094',
      });
      // 0.0233 + 0.0069 = 0.0302; 0.0975 + 0.0025 = 0.1; sum 0.1302.
      expect(res.totals).toEqual({
        table_priced_usd: '0.0302',
        provider_reported_usd: '0.1',
        total_usd: '0.1302',
      });

      // Identity restated as arithmetic over the returned strings, so a
      // change in either side is caught even if both literals were edited.
      const sum = (pick: (p: UsageProjectEntry) => string) =>
        Math.round((Number(pick(a)) + Number(pick(b))) * 1e6);
      expect(sum((p) => p.cost.table_priced_usd)).toBe(
        Math.round(Number(res.totals.table_priced_usd) * 1e6),
      );
      expect(sum((p) => p.cost.provider_reported_usd)).toBe(
        Math.round(Number(res.totals.provider_reported_usd) * 1e6),
      );
      expect(sum((p) => p.cost.total_usd)).toBe(Math.round(Number(res.totals.total_usd) * 1e6));

      // A disabled project is still reported — it is exactly the one an
      // operator wants a final spend figure for.
      expect(b.status).toBe('disabled');
      expect(b.project_name).toBe('Beta');
    });

    it('a project with no rows at all still appears, with zeros', async () => {
      const h = makeService({
        identities: [
          identity({ id: PROJECT_A }),
          identity({ id: PROJECT_B, name: 'Beta', firebaseAud: null }),
        ],
        events: [eventRow({ project_id: PROJECT_A, table_priced_usd: '0.0002' })],
        charges: [],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });
      const b = projectOf(res, PROJECT_B);

      // An aggregator must be able to see the app exists and spent nothing,
      // rather than having to guess from an absent key.
      expect(b.requests).toEqual({ total: 0, completed: 0, failed: 0, timeout: 0, uncosted: 0 });
      expect(b.cost).toEqual({
        table_priced_usd: '0',
        provider_reported_usd: '0',
        total_usd: '0',
      });
      expect(b.by_model).toEqual([]);
      expect(b.firebase_aud).toBeNull();
    });
  });

  describe('request counters and `uncosted`', () => {
    it('counters are summed across models', async () => {
      const h = makeService({
        identities: [identity()],
        events: [
          eventRow({
            model: 'm1',
            request_count: 10,
            completed_count: 7,
            failed_count: 2,
            timeout_count: 1,
          }),
          eventRow({
            model: 'm2',
            request_count: 4,
            completed_count: 4,
            failed_count: 0,
            timeout_count: 0,
          }),
        ],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });

      expect(projectOf(res, PROJECT_A).requests).toMatchObject({
        total: 14,
        completed: 11,
        failed: 2,
        timeout: 1,
      });
    });

    it('a queue project whose rows are all unpriced-but-charged reports uncosted 0', async () => {
      // Without the charged_count correction this would report 10 — i.e.
      // essentially ALL queue traffic would read as uncosted, since
      // `ops/pricing/` carries no CSV for fal or Pika.
      const h = makeService({
        identities: [identity()],
        events: [
          eventRow({
            provider: 'fal',
            model: 'fal-ai/flux/dev',
            request_count: 10,
            completed_count: 10,
            table_priced_usd: '0',
            unpriced_count: 10,
          }),
        ],
        charges: [
          chargeRow({
            provider: 'fal',
            model: 'fal-ai/flux/dev',
            provider_reported_usd: '0.5000',
            charged_count: 10,
          }),
        ],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });
      const p = projectOf(res, PROJECT_A);

      expect(p.requests.uncosted).toBe(0);
      expect(p.cost.total_usd).toBe('0.5');
    });

    it('a partially settled window keeps the unsettled remainder as uncosted', async () => {
      const h = makeService({
        identities: [identity()],
        events: [
          eventRow({
            provider: 'fal',
            model: 'fal-ai/flux/dev',
            request_count: 10,
            unpriced_count: 10,
          }),
        ],
        charges: [
          chargeRow({
            provider: 'fal',
            model: 'fal-ai/flux/dev',
            provider_reported_usd: '0.2000',
            charged_count: 4,
          }),
        ],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });

      expect(projectOf(res, PROJECT_A).requests.uncosted).toBe(6);
    });

    it('more charges than unpriced events floors uncosted at 0, never negative', async () => {
      // Real case: charges whose events landed in the PREVIOUS window
      // (events filter on ts, charges on billed_ts).
      const h = makeService({
        identities: [identity()],
        events: [
          eventRow({
            provider: 'fal',
            model: 'fal-ai/flux/dev',
            request_count: 3,
            unpriced_count: 3,
          }),
        ],
        charges: [
          chargeRow({
            provider: 'fal',
            model: 'fal-ai/flux/dev',
            provider_reported_usd: '0.9000',
            charged_count: 10,
          }),
        ],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });

      expect(projectOf(res, PROJECT_A).requests.uncosted).toBe(0);
    });
  });

  describe('window validation', () => {
    it('rejects to == from with a ValidationError', async () => {
      const h = makeService({ identities: [identity()] });

      await expect(h.service.getUsage({ startDate: FROM, endDate: FROM })).rejects.toBeInstanceOf(
        ValidationError,
      );
      expect(h.repo.aggregateEvents).not.toHaveBeenCalled();
    });

    it('rejects to < from with a ValidationError', async () => {
      const h = makeService({ identities: [identity()] });

      await expect(h.service.getUsage({ startDate: TO, endDate: FROM })).rejects.toBeInstanceOf(
        ValidationError,
      );
      expect(h.repo.aggregateEvents).not.toHaveBeenCalled();
    });

    it('rejects a window longer than 366 days', async () => {
      const h = makeService({ identities: [identity()] });
      const start = new Date('2026-01-01T00:00:00.000Z');
      const overLong = new Date(start.getTime() + 366 * MS_PER_DAY + 1);

      await expect(
        h.service.getUsage({ startDate: start, endDate: overLong }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(h.service.getUsage({ startDate: start, endDate: overLong })).rejects.toThrow(
        /366 days/,
      );
      expect(h.repo.aggregateEvents).not.toHaveBeenCalled();
    });

    it('accepts exactly 366 days (the boundary is inclusive)', async () => {
      const h = makeService({ identities: [identity()] });
      const start = new Date('2026-01-01T00:00:00.000Z');
      const end = new Date(start.getTime() + 366 * MS_PER_DAY);

      const res = await h.service.getUsage({ startDate: start, endDate: end });

      expect(res.window.from).toBe(start.toISOString());
      expect(res.window.to).toBe(end.toISOString());
      expect(h.repo.aggregateEvents).toHaveBeenCalledTimes(1);
    });
  });

  describe('project resolution', () => {
    it('firebaseAud found → exactly that project, and ClickHouse is filtered by the RESOLVED id', async () => {
      const h = makeService({
        byAud: identity({ id: PROJECT_B, name: 'Beta', firebaseAud: AUD_B }),
        events: [eventRow({ project_id: PROJECT_B, project_name: 'Beta' })],
      });

      const res = await h.service.getUsage({ firebaseAud: AUD_B, startDate: FROM, endDate: TO });

      expect(h.projects.findIdentityByFirebaseAud).toHaveBeenCalledWith(AUD_B);
      expect(h.projects.listIdentities).not.toHaveBeenCalled();
      expect(res.projects).toHaveLength(1);
      expect(res.projects[0]?.project_id).toBe(PROJECT_B);

      // The ClickHouse filter is bound from Postgres, never from raw
      // caller input: the audience string must not reach the query.
      for (const fn of [h.repo.aggregateEvents, h.repo.aggregateCharges]) {
        const arg = fn.mock.calls[0][0];
        expect(arg.projectId).toBe(PROJECT_B);
        expect(arg.projectId).not.toBe(AUD_B);
      }
    });

    it('firebaseAud NOT found → NotFoundError, never an empty 200', async () => {
      const h = makeService({ byAud: null });

      // An empty usage report is indistinguishable from "this app had no
      // traffic" — the worst possible answer to a billing consumer.
      await expect(
        h.service.getUsage({ firebaseAud: 'typo-app', startDate: FROM, endDate: TO }),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(h.repo.aggregateEvents).not.toHaveBeenCalled();
      expect(h.repo.aggregateCharges).not.toHaveBeenCalled();
    });

    it('firebaseAud omitted → listIdentities, and the repo is called with NO projectId filter', async () => {
      const h = makeService({
        identities: [identity({ id: PROJECT_A }), identity({ id: PROJECT_B, name: 'Beta' })],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });

      expect(h.projects.listIdentities).toHaveBeenCalledTimes(1);
      expect(h.projects.findIdentityByFirebaseAud).not.toHaveBeenCalled();
      expect(res.projects.map((p) => p.project_id)).toEqual([PROJECT_A, PROJECT_B]);

      for (const fn of [h.repo.aggregateEvents, h.repo.aggregateCharges]) {
        const arg = fn.mock.calls[0][0];
        expect(arg.projectId).toBeUndefined();
        expect('projectId' in arg).toBe(false);
      }
    });

    it('both aggregates receive the same window, and the caller signal is forwarded', async () => {
      const h = makeService({ identities: [identity()] });
      const ac = new AbortController();

      await h.service.getUsage({ startDate: FROM, endDate: TO, signal: ac.signal });

      for (const fn of [h.repo.aggregateEvents, h.repo.aggregateCharges]) {
        const arg = fn.mock.calls[0][0];
        expect(arg.startDate).toBe(FROM);
        expect(arg.endDate).toBe(TO);
        expect(arg.signal).toBe(ac.signal);
      }
    });
  });

  describe('orphaned analytics rows', () => {
    it('a project_id in ClickHouse but absent from Postgres is logged, not thrown', async () => {
      const h = makeService({
        identities: [identity({ id: PROJECT_A })],
        events: [
          eventRow({ project_id: PROJECT_A, table_priced_usd: '0.0002' }),
          eventRow({
            project_id: PROJECT_ORPHAN,
            project_name: 'Deleted',
            table_priced_usd: '5.0000',
          }),
        ],
        charges: [chargeRow({ project_id: PROJECT_ORPHAN, provider_reported_usd: '7.0000' })],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });

      expect(h.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'usage_orphan_project',
          projectId: PROJECT_ORPHAN,
        }),
        expect.any(String),
      );
      // Reported projects still only contain the ones Postgres knows...
      expect(res.projects).toHaveLength(1);
      expect(res.projects[0]?.project_id).toBe(PROJECT_A);
      // ...and `totals` stays EXACTLY the sum of `projects[]`, so a
      // consumer can verify the arithmetic rather than having to trust it.
      expect(res.totals).toEqual({
        table_priced_usd: '0.0002',
        provider_reported_usd: '0',
        total_usd: '0.0002',
      });
      // The orphan's money was real, so it is reported — in its own field.
      // Dropping it silently would leave an unexplained gap the first time
      // anyone reconciled this against the provider's own ledger.
      expect(res.orphaned).toEqual({
        project_ids: [PROJECT_ORPHAN],
        cost: {
          table_priced_usd: '5',
          provider_reported_usd: '7',
          total_usd: '12',
        },
      });
    });

    it('omits the `orphaned` field entirely when every project is known', async () => {
      const h = makeService({
        identities: [identity({ id: PROJECT_A })],
        events: [eventRow({ project_id: PROJECT_A, table_priced_usd: '0.0002' })],
        charges: [],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });

      // Absent rather than an empty object: a consumer checking
      // `if (res.orphaned)` must not get a truthy value on the happy path.
      expect(res.orphaned).toBeUndefined();
      expect('orphaned' in res).toBe(false);
      expect(h.logger.warn).not.toHaveBeenCalled();
    });

    it('sums several orphans together and reports their ids sorted', async () => {
      const OTHER_ORPHAN = '99999999-9999-4999-8999-999999999999';
      const h = makeService({
        identities: [identity({ id: PROJECT_A })],
        events: [
          eventRow({ project_id: PROJECT_ORPHAN, table_priced_usd: '1.5' }),
          eventRow({ project_id: OTHER_ORPHAN, table_priced_usd: '2.25' }),
        ],
        charges: [chargeRow({ project_id: OTHER_ORPHAN, provider_reported_usd: '0.25' })],
      });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });

      expect(res.orphaned?.project_ids).toEqual([PROJECT_ORPHAN, OTHER_ORPHAN].sort());
      expect(res.orphaned?.cost).toEqual({
        table_priced_usd: '3.75',
        provider_reported_usd: '0.25',
        total_usd: '4',
      });
      expect(h.logger.warn).toHaveBeenCalledTimes(2);
    });

    it('works without a logger at all (logger is optional)', async () => {
      const repo = {
        aggregateEvents: vi.fn().mockResolvedValue([eventRow({ project_id: PROJECT_ORPHAN })]),
        aggregateCharges: vi.fn().mockResolvedValue([]),
      };
      const projects = {
        findIdentityByFirebaseAud: vi.fn(),
        listIdentities: vi.fn().mockResolvedValue([identity()]),
      };
      const service = new UsageService({
        usageRepo: repo as unknown as UsageRepo,
        projectsRepo: projects as unknown as Pick<
          ProjectsRepo,
          'findIdentityByFirebaseAud' | 'listIdentities'
        >,
      });

      await expect(service.getUsage({ startDate: FROM, endDate: TO })).resolves.toBeDefined();
    });
  });

  describe('self-describing payload', () => {
    it('window echoes the inputs as ISO strings and names both filter columns', async () => {
      const h = makeService({ identities: [identity()] });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });

      expect(res.window).toEqual({
        from: '2026-05-01T00:00:00.000Z',
        to: '2026-05-08T00:00:00.000Z',
        events_filtered_on: 'request_events.ts',
        charges_filtered_on: 'request_billing.billed_ts',
      });
    });

    it('coverage.excludes is non-empty and names the statuses analytics never sees', async () => {
      const h = makeService({ identities: [identity()] });

      const res = await h.service.getUsage({ startDate: FROM, endDate: TO });

      // A consumer must not read absence as zero: 401s and 429s are
      // rejected before the stats buffer ever runs.
      expect(res.coverage.excludes.length).toBeGreaterThan(0);
      expect(res.coverage.excludes.some((line) => line.includes('401'))).toBe(true);
      expect(res.coverage.excludes.some((line) => line.includes('429'))).toBe(true);
    });
  });

  describe('error propagation', () => {
    it('a ClickHouse failure bubbles rather than yielding a partial report', async () => {
      const h = makeService({ identities: [identity()] });
      h.repo.aggregateCharges.mockRejectedValue(new Error('CH-down'));

      await expect(h.service.getUsage({ startDate: FROM, endDate: TO })).rejects.toThrow('CH-down');
    });
  });
});
