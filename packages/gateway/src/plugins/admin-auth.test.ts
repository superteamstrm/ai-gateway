import { ValidationError } from '@ai-gateway/shared';
import Fastify, { type LightMyRequestResponse } from 'fastify';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultLogSerializers } from '../app.js';
import { ADMIN_KEY_HEADER, adminAuthPlugin } from './admin-auth.js';
import { errorHandlerPlugin } from './error.js';

/**
 * Unit tests for `adminAuthPlugin` — the credential guarding the
 * cross-tenant usage export.
 *
 * The plugin is mounted the way `app.ts` mounts it: a Fastify scope of
 * its own, a SIBLING of the tenant `/v1` scope, carrying NEITHER
 * `authPlugin` nor `rateLimitPlugin`. A public `/health` outside the
 * scope is registered alongside so "the hook is scoped, not global" is
 * an assertion rather than an assumption.
 *
 * What is being pinned here is mostly negative space: every way of
 * presenting a not-quite-right credential must land on the same 401,
 * and the credential itself must never appear in a log line. Those are
 * the two properties an attacker and an auditor respectively care
 * about, and neither is visible from a green happy path.
 */

/** 32 base62 chars, deliberately sharing no 6-char run with any log field. */
const ADMIN_KEY = 'Zq7Z4kR2mVx9TbN6wLp3JhD8sYgC1fEu';

/**
 * Captures pino log lines for assertion, with the same serializers the
 * production app installs — the audit assertions below read the real
 * serialization path, not a simplified one.
 */
function withCapturedLogs() {
  const logs: Array<Record<string, unknown>> = [];
  const stream = {
    write(s: string): void {
      logs.push(JSON.parse(s));
    },
  };
  const logger = pino(
    { level: 'trace', serializers: defaultLogSerializers },
    stream as unknown as Parameters<typeof pino>[1],
  );
  return { logger, logs };
}

async function buildTestApp(adminKey: string = ADMIN_KEY) {
  const { logger, logs } = withCapturedLogs();
  const app = Fastify({ loggerInstance: logger });
  const handler = vi.fn(async () => ({ ok: true }));

  await app.register(errorHandlerPlugin);
  // Outside the admin scope — proves the onRequest hook lifts only into
  // the scope it was registered in.
  app.get('/health', async () => ({ status: 'ok' }));
  await app.register(
    async (scope) => {
      await scope.register(adminAuthPlugin, { adminKey });
      scope.get('/admin/usage', handler);
    },
    { prefix: '/v1' },
  );
  return { app, handler, logs };
}

type Handles = Awaited<ReturnType<typeof buildTestApp>>;

function callAdmin(
  app: Handles['app'],
  headers: Record<string, string | string[]> = {},
): Promise<LightMyRequestResponse> {
  return app.inject({ method: 'GET', url: '/v1/admin/usage', headers });
}

describe('adminAuthPlugin — rejection', () => {
  let handles: Handles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('returns 401 AUTH_FAILED when the X-Admin-Key header is missing', async () => {
    handles = await buildTestApp();

    const res = await callAdmin(handles.app);

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('AUTH_FAILED');
    expect(handles.handler).not.toHaveBeenCalled();
  });

  it('returns 401 AUTH_FAILED when the key is wrong', async () => {
    handles = await buildTestApp();

    const res = await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: 'completely-different' });

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('AUTH_FAILED');
    expect(handles.handler).not.toHaveBeenCalled();
  });

  it('missing and wrong land on the SAME response shape — status, code, key set', async () => {
    handles = await buildTestApp();

    const missing = await callAdmin(handles.app);
    const wrong = await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: 'nearly-right' });

    expect(missing.statusCode).toBe(wrong.statusCode);
    expect(missing.json().error.code).toBe(wrong.json().error.code);
    expect(Object.keys(missing.json())).toEqual(Object.keys(wrong.json()));
    expect(Object.keys(missing.json().error).sort()).toEqual(
      Object.keys(wrong.json().error).sort(),
    );
    // Nothing beyond the standard envelope — no `hint`, no `expected`,
    // no echo of what was presented.
    expect(Object.keys(missing.json().error).sort()).toEqual(['code', 'message']);
  });

  it('distinguishes ABSENT from WRONG, but never wrong from nearly-right', async () => {
    // A deliberate split, resolved 2026-09-17 after a test flagged the
    // code and its comment disagreeing.
    //
    // HIDDEN: every wrong key gets one identical message, so a guess
    // cannot be told from a near-miss. That, plus the constant-time
    // compare, is what stops the credential being probed a character at
    // a time — and it is asserted in the near-miss block below.
    //
    // NOT hidden: "you sent no credential at all" reads differently from
    // "your credential is wrong". An attacker learns nothing from it —
    // they know what they sent — while an operator chasing a proxy that
    // strips the header saves an hour. Pinned so the two messages are
    // not quietly merged in the name of a symmetry that buys nothing.
    handles = await buildTestApp();

    const missing = await callAdmin(handles.app);
    const wrong = await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: 'nearly-right' });

    expect(missing.json().error.message).toBe(`Missing ${ADMIN_KEY_HEADER} header`);
    expect(wrong.json().error.message).toBe('Invalid admin credential');
    expect(missing.json().error.message).not.toBe(wrong.json().error.message);
  });

  it('never echoes the presented credential back in the 401 body', async () => {
    handles = await buildTestApp();

    const res = await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: 'presented-secret-value' });

    expect(res.body).not.toContain('presented-secret-value');
  });

  it('a tenant Bearer token in Authorization does NOT authenticate this scope', async () => {
    handles = await buildTestApp();

    const apiKey = await callAdmin(handles.app, {
      authorization: 'Bearer agw_live_abcdefghijklmnopqrstuvwxyz012345',
    });
    const jwt = await callAdmin(handles.app, { authorization: 'Bearer eyJhbGciOi-fake-jwt' });

    expect(apiKey.statusCode).toBe(401);
    expect(jwt.statusCode).toBe(401);
    expect(handles.handler).not.toHaveBeenCalled();
  });

  it('an admin key placed in Authorization instead of X-Admin-Key is inert', async () => {
    handles = await buildTestApp();

    const res = await callAdmin(handles.app, { authorization: `Bearer ${ADMIN_KEY}` });

    expect(res.statusCode).toBe(401);
    expect(handles.handler).not.toHaveBeenCalled();
  });
});

describe('adminAuthPlugin — near-miss credentials (what the hash + timingSafeEqual is for)', () => {
  let handles: Handles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('rejects a key that is a strict PREFIX of the real one', async () => {
    handles = await buildTestApp();

    const res = await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: ADMIN_KEY.slice(0, -1) });

    expect(res.statusCode).toBe(401);
    expect(handles.handler).not.toHaveBeenCalled();
  });

  it('rejects a one-character prefix (length mismatch must not throw from timingSafeEqual)', async () => {
    // The pre-hash exists so `timingSafeEqual` never sees two different
    // lengths — unhashed it throws, and a throw from inside the hook
    // would surface as 500 INTERNAL_ERROR, itself a length oracle.
    handles = await buildTestApp();

    const res = await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: ADMIN_KEY.slice(0, 1) });

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('AUTH_FAILED');
  });

  it('rejects the real key with an appended SUFFIX', async () => {
    handles = await buildTestApp();

    const res = await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: `${ADMIN_KEY}x` });

    expect(res.statusCode).toBe(401);
    expect(handles.handler).not.toHaveBeenCalled();
  });

  it('rejects a key differing only in the LAST character (same length, one bit of content)', async () => {
    const last = ADMIN_KEY.at(-1);
    const flipped = `${ADMIN_KEY.slice(0, -1)}${last === 'u' ? 'v' : 'u'}`;
    expect(flipped).toHaveLength(ADMIN_KEY.length);
    expect(flipped).not.toBe(ADMIN_KEY);

    handles = await buildTestApp();
    const res = await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: flipped });

    expect(res.statusCode).toBe(401);
    expect(handles.handler).not.toHaveBeenCalled();
  });

  it('rejects a key differing only in CASE', async () => {
    handles = await buildTestApp();

    const res = await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: ADMIN_KEY.toLowerCase() });

    expect(res.statusCode).toBe(401);
    expect(handles.handler).not.toHaveBeenCalled();
  });

  it('REJECTS a duplicated X-Admin-Key header, even when one copy is correct', async () => {
    handles = await buildTestApp();

    const firstCorrect = await callAdmin(handles.app, {
      [ADMIN_KEY_HEADER]: [ADMIN_KEY, 'second-value'],
    });
    const firstWrong = await callAdmin(handles.app, {
      [ADMIN_KEY_HEADER]: ['wrong-value', ADMIN_KEY],
    });

    // Whatever the arity, the outcome is a decision — never a 500 from
    // handing an array to createHash().
    expect(firstCorrect.statusCode).not.toBe(500);
    expect(firstWrong.statusCode).not.toBe(500);

    // BOTH are 401, and that is the intended outcome rather than an
    // accident. Node's HTTP layer joins duplicate values of an ordinary
    // header into one comma-separated STRING ('a,b') rather than an
    // array — only a handful of headers such as set-cookie become
    // arrays. So the comparison sees 'key,second-value', which is not
    // the key, and refuses it.
    //
    // Refusing is the behaviour we want. A request carrying two
    // different credentials is anomalous — request smuggling, a broken
    // proxy, a confused client — and silently honouring whichever copy
    // happens to come first would make the gateway's answer depend on
    // ordering nobody controls. Pinned so a future "take the first one"
    // convenience fix has to argue with this comment.
    expect(firstCorrect.statusCode).toBe(401);
    expect(firstWrong.statusCode).toBe(401);
  });

  it('rejects an empty header value with 401, not 500', async () => {
    handles = await buildTestApp();

    const res = await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: '' });

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('AUTH_FAILED');
  });
});

describe('adminAuthPlugin — acceptance', () => {
  let handles: Handles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('runs the handler when the exact key is presented', async () => {
    handles = await buildTestApp();

    const res = await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: ADMIN_KEY });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(handles.handler).toHaveBeenCalledTimes(1);
  });

  it('accepts the header regardless of the case it was sent in (HTTP header semantics)', async () => {
    handles = await buildTestApp();

    const res = await callAdmin(handles.app, { 'X-Admin-Key': ADMIN_KEY });

    expect(res.statusCode).toBe(200);
    expect(handles.handler).toHaveBeenCalledTimes(1);
  });

  it('leaves routes outside the admin scope public (the hook is scoped, not global)', async () => {
    handles = await buildTestApp();

    const res = await handles.app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });
});

describe('adminAuthPlugin — configuration', () => {
  it('an empty adminKey throws at REGISTRATION (boot), not per request', async () => {
    const app = Fastify({ logger: false });
    const handler = vi.fn(async () => ({ ok: true }));
    await app.register(errorHandlerPlugin);
    // NOT awaited: the failure must surface from boot, so `ready()` is
    // what we assert on.
    app.register(
      async (scope) => {
        await scope.register(adminAuthPlugin, { adminKey: '' });
        scope.get('/admin/usage', handler);
      },
      { prefix: '/v1' },
    );

    let caught: unknown;
    try {
      await app.ready();
    } catch (err) {
      caught = err;
    }

    // An empty key would make `safeEqual('', '')` true, so a caller
    // sending an empty header would authenticate. Failing at boot means
    // a misconfigured deploy never starts, rather than starting wide
    // open and 200-ing an anonymous cross-tenant read.
    expect(caught).toBeInstanceOf(ValidationError);
    expect((caught as ValidationError).message).toContain('adminKey must be non-empty');
    expect((caught as ValidationError).statusCode).toBe(400);
    // No request was involved in producing that failure.
    expect(handler).not.toHaveBeenCalled();

    await app.close().catch(() => undefined);
  });

  it('a non-empty adminKey boots cleanly', async () => {
    const handles = await buildTestApp('k');
    await expect(handles.app.ready()).resolves.toBeDefined();
    await handles.app.close();
  });
});

describe('adminAuthPlugin — audit log', () => {
  let handles: Handles;

  afterEach(async () => {
    await handles.app.close();
  });

  it("a successful call logs event: 'admin_read' with route, method and remote address", async () => {
    handles = await buildTestApp();

    await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: ADMIN_KEY });

    const audit = handles.logs.filter((l) => l.event === 'admin_read');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      event: 'admin_read',
      route: '/v1/admin/usage',
      method: 'GET',
      msg: 'admin credential accepted',
    });
    expect(typeof audit[0]?.remoteAddress).toBe('string');
  });

  it('logs NOTHING containing the key — not the key, not any 6-character run of it', async () => {
    handles = await buildTestApp();

    await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: ADMIN_KEY });

    const serialized = JSON.stringify(handles.logs);
    expect(serialized).not.toContain(ADMIN_KEY);
    // A prefix is as good as the key for a brute-force: assert no
    // contiguous run of the credential survives anywhere in the log,
    // which also covers a future "first 8 chars for correlation" idea.
    const leaked: string[] = [];
    for (let len = 6; len <= ADMIN_KEY.length; len += 1) {
      for (let start = 0; start + len <= ADMIN_KEY.length; start += 1) {
        const fragment = ADMIN_KEY.slice(start, start + len);
        if (serialized.includes(fragment)) leaked.push(fragment);
      }
    }
    expect(leaked).toEqual([]);
  });

  it('a REJECTED call writes no admin_read line (the audit records reads, not attempts)', async () => {
    handles = await buildTestApp();

    await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: 'wrong' });

    expect(handles.logs.filter((l) => l.event === 'admin_read')).toHaveLength(0);
  });

  it('a rejected call leaks neither the real key nor the presented one into the log', async () => {
    handles = await buildTestApp();

    await callAdmin(handles.app, { [ADMIN_KEY_HEADER]: 'presented-but-wrong-secret' });

    const serialized = JSON.stringify(handles.logs);
    expect(serialized).not.toContain(ADMIN_KEY);
    expect(serialized).not.toContain('presented-but-wrong-secret');
  });
});
