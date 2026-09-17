import type { UsageResponse, UsageService } from '@ai-gateway/core';
import { NotFoundError, ValidationError } from '@ai-gateway/shared';
import type { LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';
import { ADMIN_KEY_HEADER } from '../../plugins/admin-auth.js';

/**
 * Integration tests for `GET /v1/admin/usage`. Boundary-only — the
 * aggregation, the Decimal math and the 366-day window cap live in
 * `core/usage/usage-service.test.ts`. What is pinned here is the wiring
 * between an HTTP query string and `UsageService.getUsage`:
 *
 *   - `firebase_aud` present → one project; ABSENT → the key is
 *     genuinely absent from the service input, not `undefined`, because
 *     "all applications" is a distinct branch in the service.
 *   - Date parsing, which is load-bearing: a bare `2026-09-01` must
 *     become UTC midnight EXACTLY. `new Date('2026-09-01T00:00:00')`
 *     (no Z) is LOCAL, and accepting both forms without normalising
 *     would shift a billing window by the server's offset — silently,
 *     and differently per deploy.
 *   - `.strict()` on the schema: a misspelled parameter must be a 400,
 *     never a silently ignored filter returning a WIDER window than the
 *     caller asked for.
 *   - Error propagation with the service's own status codes.
 *
 * The app is built with `adminUsage` only and no `authServices`, which
 * is exactly the shape `app.ts` produces: a sibling scope carrying
 * neither the tenant auth hook nor the rate limiter.
 */

const ADMIN_KEY = 'admin-usage-route-test-key-000001';
const AUD = 'firebase-app-aud';

function sampleUsage(): UsageResponse {
  return {
    window: {
      from: '2026-09-01T00:00:00.000Z',
      to: '2026-09-02T00:00:00.000Z',
      events_filtered_on: 'request_events.ts',
      charges_filtered_on: 'request_billing.billed_ts',
    },
    projects: [
      {
        project_id: '11111111-1111-1111-1111-111111111111',
        project_name: 'aging-app',
        firebase_aud: AUD,
        status: 'active',
        requests: { total: 7, completed: 6, failed: 1, timeout: 0, uncosted: 2 },
        cost: {
          table_priced_usd: '0.0042',
          provider_reported_usd: '1.2300',
          total_usd: '1.2342',
        },
        by_model: [
          {
            provider: 'fal',
            model: 'fal-ai/flux/dev',
            request_count: 5,
            completed_count: 5,
            failed_count: 0,
            timeout_count: 0,
            input_tokens: 0,
            output_tokens: 0,
            table_priced_usd: '0',
            provider_reported_usd: '1.2300',
            total_usd: '1.2300',
          },
          {
            provider: 'google',
            model: 'gemini-2.5-flash',
            request_count: 2,
            completed_count: 1,
            failed_count: 1,
            timeout_count: 0,
            input_tokens: 1200,
            output_tokens: 340,
            table_priced_usd: '0.0042',
            provider_reported_usd: '0',
            total_usd: '0.0042',
          },
        ],
      },
    ],
    totals: {
      table_priced_usd: '0.0042',
      provider_reported_usd: '1.2300',
      total_usd: '1.2342',
    },
    coverage: {
      excludes: ['401 — rejected authentication: never reaches analytics'],
    },
  };
}

interface Handles {
  app: Awaited<ReturnType<typeof buildApp>>;
  usageService: { getUsage: ReturnType<typeof vi.fn> };
}

async function setup(): Promise<Handles> {
  const usageService = { getUsage: vi.fn() };
  const app = await buildApp({
    logger: false,
    adminUsage: {
      usageService: usageService as unknown as Pick<UsageService, 'getUsage'>,
      adminKey: ADMIN_KEY,
    },
  });
  return { app, usageService };
}

function getUsage(handles: Handles, query: string): Promise<LightMyRequestResponse> {
  return handles.app.inject({
    method: 'GET',
    url: `/v1/admin/usage${query}`,
    headers: { [ADMIN_KEY_HEADER]: ADMIN_KEY },
  });
}

interface ServiceInput {
  firebaseAud?: string;
  startDate: Date;
  endDate: Date;
}

function firstInput(handles: Handles): ServiceInput {
  const call = handles.usageService.getUsage.mock.calls[0];
  expect(call).toBeDefined();
  return call?.[0] as ServiceInput;
}

describe('GET /v1/admin/usage — happy path', () => {
  let handles: Handles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('firebase_aud + from + to reach the service and the DTO comes back verbatim with 200', async () => {
    handles = await setup();
    const dto = sampleUsage();
    handles.usageService.getUsage.mockResolvedValue(dto);

    const res = await getUsage(handles, `?firebase_aud=${AUD}&from=2026-09-01&to=2026-09-02`);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(dto);
    // Exact argument object: firebaseAud resolved from the snake_case
    // query key, both bounds as Dates, and NOTHING else — in particular
    // no `signal` (see the route's TODO #20 note: Fastify v5 aborts
    // request.signal ~40ms in, so forwarding it would cancel the
    // ClickHouse read mid-flight).
    expect(handles.usageService.getUsage).toHaveBeenCalledTimes(1);
    expect(handles.usageService.getUsage).toHaveBeenCalledWith({
      firebaseAud: AUD,
      startDate: new Date('2026-09-01T00:00:00.000Z'),
      endDate: new Date('2026-09-02T00:00:00.000Z'),
    });
    const input = firstInput(handles);
    expect(input.startDate).toBeInstanceOf(Date);
    expect(input.endDate).toBeInstanceOf(Date);
    expect(Object.keys(input).sort()).toEqual(['endDate', 'firebaseAud', 'startDate']);
  });

  it('omitting firebase_aud calls the service WITHOUT the key at all (the all-applications path)', async () => {
    handles = await setup();
    handles.usageService.getUsage.mockResolvedValue(sampleUsage());

    const res = await getUsage(handles, '?from=2026-09-01&to=2026-09-02');

    expect(res.statusCode).toBe(200);
    const input = firstInput(handles);
    // `toHaveBeenCalledWith` treats an explicit `undefined` as absent,
    // so it cannot tell `{firebaseAud: undefined}` from `{}` — and the
    // service branches on presence. Assert the key itself.
    expect('firebaseAud' in input).toBe(false);
    expect(Object.keys(input).sort()).toEqual(['endDate', 'startDate']);
  });

  it('an empty projects list is still a 200 (no rows is an answer, not a 404)', async () => {
    handles = await setup();
    const empty: UsageResponse = {
      ...sampleUsage(),
      projects: [],
      totals: { table_priced_usd: '0', provider_reported_usd: '0', total_usd: '0' },
    };
    handles.usageService.getUsage.mockResolvedValue(empty);

    const res = await getUsage(handles, '?from=2026-09-01&to=2026-09-02');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(empty);
  });
});

describe('GET /v1/admin/usage — date parsing', () => {
  let handles: Handles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('a bare YYYY-MM-DD becomes UTC midnight EXACTLY, never the server-local one', async () => {
    handles = await setup();
    handles.usageService.getUsage.mockResolvedValue(sampleUsage());

    await getUsage(handles, '?from=2026-09-01&to=2026-09-30');

    const input = firstInput(handles);
    // The whole point: `new Date('2026-09-01T00:00:00')` (no Z) is LOCAL
    // time. On a UTC+3 host that is 2026-08-31T21:00Z and the export
    // silently covers three extra hours of the previous day. The route
    // appends the Z itself, so this assertion holds in every timezone.
    expect(input.startDate.toISOString()).toBe('2026-09-01T00:00:00.000Z');
    expect(input.endDate.toISOString()).toBe('2026-09-30T00:00:00.000Z');
    expect(input.startDate.getTime() % 86_400_000).toBe(0);
  });

  it('a full ISO-8601 instant with Z is passed through unchanged', async () => {
    handles = await setup();
    handles.usageService.getUsage.mockResolvedValue(sampleUsage());

    await getUsage(handles, '?from=2026-09-01T12:34:56.789Z&to=2026-09-02T00:00:00.000Z');

    const input = firstInput(handles);
    expect(input.startDate.toISOString()).toBe('2026-09-01T12:34:56.789Z');
    expect(input.endDate.toISOString()).toBe('2026-09-02T00:00:00.000Z');
  });

  it('the two forms can be mixed in one call', async () => {
    handles = await setup();
    handles.usageService.getUsage.mockResolvedValue(sampleUsage());

    await getUsage(handles, '?from=2026-09-01&to=2026-09-02T06:00:00.000Z');

    const input = firstInput(handles);
    expect(input.startDate.toISOString()).toBe('2026-09-01T00:00:00.000Z');
    expect(input.endDate.toISOString()).toBe('2026-09-02T06:00:00.000Z');
  });
});

describe('GET /v1/admin/usage — query validation', () => {
  let handles: Handles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('a garbage `from` is 400 VALIDATION naming the offending field', async () => {
    handles = await setup();

    const res = await getUsage(handles, '?from=yesterday&to=2026-09-02');

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(res.json().error.message).toContain('from');
    expect(res.json().error.message).toContain('not a valid date');
    expect(handles.usageService.getUsage).not.toHaveBeenCalled();
  });

  it('a garbage `to` is 400 VALIDATION naming `to`, not `from`', async () => {
    handles = await setup();

    const res = await getUsage(handles, '?from=2026-09-01&to=2026-13-45');

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(res.json().error.message).toContain('to');
    expect(handles.usageService.getUsage).not.toHaveBeenCalled();
  });

  it('an empty `from` value is 400, not an epoch-zero window', async () => {
    handles = await setup();

    const res = await getUsage(handles, '?from=&to=2026-09-02');

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(handles.usageService.getUsage).not.toHaveBeenCalled();
  });

  it('a missing `from` is 400 and names the field', async () => {
    handles = await setup();

    const res = await getUsage(handles, '?to=2026-09-02');

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(res.json().error.message).toContain('from');
    expect(handles.usageService.getUsage).not.toHaveBeenCalled();
  });

  it('a missing `to` is 400 and names the field', async () => {
    handles = await setup();

    const res = await getUsage(handles, '?from=2026-09-01');

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(res.json().error.message).toContain('to');
    expect(handles.usageService.getUsage).not.toHaveBeenCalled();
  });

  it('no query string at all is 400', async () => {
    handles = await setup();

    const res = await getUsage(handles, '');

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(handles.usageService.getUsage).not.toHaveBeenCalled();
  });

  it('a misspelled query key is 400 — .strict() must not silently widen the window', async () => {
    handles = await setup();

    // `firebase_ausd` instead of `firebase_aud`. Without .strict() this
    // would return EVERY project's spend while the caller believes they
    // filtered to one — the worst possible failure for a cross-tenant
    // export, because it looks like a successful answer.
    const res = await getUsage(handles, `?firebase_ausd=${AUD}&from=2026-09-01&to=2026-09-02`);

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(res.json().error.message).toContain('firebase_ausd');
    expect(handles.usageService.getUsage).not.toHaveBeenCalled();
  });

  it('an unrelated extra parameter is 400 too (no tolerated passengers)', async () => {
    handles = await setup();

    const res = await getUsage(handles, '?from=2026-09-01&to=2026-09-02&project_id=whatever');

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(handles.usageService.getUsage).not.toHaveBeenCalled();
  });
});

describe('GET /v1/admin/usage — error propagation', () => {
  let handles: Handles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('NotFoundError from the service → 404 NOT_FOUND', async () => {
    handles = await setup();
    handles.usageService.getUsage.mockRejectedValue(
      new NotFoundError(`no project for firebase_aud=${AUD}`),
    );

    const res = await getUsage(handles, `?firebase_aud=${AUD}&from=2026-09-01&to=2026-09-02`);

    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('ValidationError from the service → 400 VALIDATION (e.g. the 366-day window cap)', async () => {
    handles = await setup();
    handles.usageService.getUsage.mockRejectedValue(
      new ValidationError('window must not exceed 366 days (got 400.0)'),
    );

    const res = await getUsage(handles, '?from=2025-01-01&to=2026-09-02');

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(res.json().error.message).toContain('366');
    // Reached the service — this 400 is the service's, not the schema's.
    expect(handles.usageService.getUsage).toHaveBeenCalledTimes(1);
  });
});

describe('GET /v1/admin/usage — scope', () => {
  let handles: Handles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('is behind the admin credential: no X-Admin-Key → 401 and the service is never called', async () => {
    handles = await setup();
    handles.usageService.getUsage.mockResolvedValue(sampleUsage());

    const res = await handles.app.inject({
      method: 'GET',
      url: '/v1/admin/usage?from=2026-09-01&to=2026-09-02',
    });

    expect(res.statusCode).toBe(401);
    expect(handles.usageService.getUsage).not.toHaveBeenCalled();
  });

  it('auth runs BEFORE query validation — a malformed query without the key is 401, not 400', async () => {
    handles = await setup();

    const res = await handles.app.inject({
      method: 'GET',
      url: '/v1/admin/usage?from=garbage',
    });

    expect(res.statusCode).toBe(401);
    expect(handles.usageService.getUsage).not.toHaveBeenCalled();
  });
});
