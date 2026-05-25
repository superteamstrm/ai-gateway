import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';

describe('health routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp({ logger: false });
  });

  afterEach(async () => {
    await app.close();
  });

  it('GET /health returns 200 with { status: "ok" }', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('GET /health responds with application/json content-type', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['content-type']).toMatch(/application\/json/);
  });

  it('GET /health/ready returns 404 until Stage 12 C3 ships the real probe', async () => {
    // Stage 11 had a no-op stub returning `{status: 'ready'}` — a
    // silent fallback in CLAUDE.md §5.3 terms (Caddy would consider
    // the gateway healthy regardless of DB/Redis/CH state). Deleted
    // in Stage 12 D1.1; C3 will register the route with a real
    // probe. Until then, 404 is the honest answer.
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(404);
  });

  it('HEAD /health is supported (Fastify auto-derives from GET)', async () => {
    const res = await app.inject({ method: 'HEAD', url: '/health' });
    expect(res.statusCode).toBe(200);
  });

  it('GET /health/unknown returns 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/unknown' });
    expect(res.statusCode).toBe(404);
  });
});
