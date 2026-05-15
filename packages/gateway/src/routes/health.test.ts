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

  it('GET /health/ready returns 200 with { status: "ready" }', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ready' });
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
