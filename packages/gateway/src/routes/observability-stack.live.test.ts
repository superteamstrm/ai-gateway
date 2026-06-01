/**
 * Stage 11 C15 — live e2e for the docker-compose observability stack.
 *
 * Verifies that the Prometheus + Grafana + Alertmanager containers
 * defined under `--profile observability` in docker-compose.yml
 * actually wire together with the gateway + worker /metrics endpoints
 * and the provisioned dashboards / rule files in `ops/`.
 *
 * Catches problems that no other layer of tests covers:
 *
 *   - Dashboard JSON schema drift across Grafana versions (the
 *     provisioner silently logs and skips broken dashboards — only
 *     a live `/api/search` confirms they actually loaded).
 *   - Rule file expression typos that pass `promtool check rules`
 *     but fail Prometheus's own validator on startup.
 *   - Alertmanager YAML structure errors (amtool catches most but
 *     not the route → receiver wiring).
 *   - Scrape target reachability (gateway /metrics must work from
 *     inside the prometheus container's network — different from
 *     localhost smoke tests).
 *   - /metrics performance budget (§11.6: < 100 ms wall-clock).
 *
 * GATED. Default `pnpm test` skips this entire block. Run with:
 *
 *   docker compose --profile observability up -d
 *   OBSERVABILITY_LIVE_TEST=1 pnpm test observability-stack.live
 *
 * Gate is intentionally separate from `FAL_LIVE_TEST` — this test
 * doesn't need fal credentials, only the docker stack.
 *
 * Pre-conditions the operator must satisfy:
 *
 *   1. Gateway running with `PROMETHEUS_METRICS=1` (otherwise the
 *      `/metrics` endpoint is unregistered, scrape returns 404).
 *   2. Worker running with `PROMETHEUS_METRICS=1` (same; the
 *      side-port server in `startMetricsServer` is gated on the
 *      flag via DI in `packages/worker/src/di.ts`).
 *   3. `docker compose --profile observability up -d` has reported
 *      healthy for prometheus, grafana, alertmanager.
 */

import { describe, expect, it } from 'vitest';

const LIVE = process.env.OBSERVABILITY_LIVE_TEST === '1';

const PROMETHEUS_URL = process.env.PROMETHEUS_URL ?? 'http://localhost:9090';
const GRAFANA_URL = process.env.GRAFANA_URL ?? 'http://localhost:3001';
const ALERTMANAGER_URL = process.env.ALERTMANAGER_URL ?? 'http://localhost:9093';
const GATEWAY_METRICS_URL = process.env.GATEWAY_METRICS_URL ?? 'http://localhost:3000/metrics';
const WORKER_METRICS_URL = process.env.WORKER_METRICS_URL ?? 'http://localhost:9100/metrics';

// §11.6 budget. The serializer (`prom-client.register.metrics()`) runs in
// ~5-15 ms on commodity hardware at the current ~220 series. The 100ms
// bar leaves an order-of-magnitude headroom — if this test fails, the
// /metrics path has acquired a synchronous I/O hop that doesn't belong.
const METRICS_SCRAPE_BUDGET_MS = 100;

/**
 * Fetch a JSON response with a short timeout. Live e2e tests should
 * surface "container hung" as a clear test failure, not a vitest
 * default 5s default-timeout abort which buries the cause.
 */
async function fetchJson<T = unknown>(url: string, timeoutMs = 3000): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`GET ${url} → ${res.status} ${res.statusText}`);
  }
  return (await res.json()) as T;
}

describe.skipIf(!LIVE)('Stage 11 C15: observability stack live', () => {
  describe('/metrics endpoints', () => {
    it('gateway /metrics returns Prometheus text format under the 100 ms budget', async () => {
      const start = performance.now();
      const res = await fetch(GATEWAY_METRICS_URL, { signal: AbortSignal.timeout(3000) });
      const elapsed = performance.now() - start;

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/text\/plain.*version=0\.0\.4/);
      const body = await res.text();
      // Smoke: at minimum, the standard prom-client process metrics
      // must be present (proves the registry collected SOMETHING).
      expect(body).toMatch(/^process_cpu_seconds_total /m);
      expect(body).toMatch(/^nodejs_heap_size_total_bytes /m);
      expect(elapsed).toBeLessThan(METRICS_SCRAPE_BUDGET_MS);
    });

    it('worker /metrics returns Prometheus text format under the 100 ms budget', async () => {
      const start = performance.now();
      const res = await fetch(WORKER_METRICS_URL, { signal: AbortSignal.timeout(3000) });
      const elapsed = performance.now() - start;

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/text\/plain.*version=0\.0\.4/);
      const body = await res.text();
      // Worker doesn't host queue routes but DOES emit the
      // worker_jobs_processed_total family — the side-port server
      // shares the gateway's MetricsRecorder schema via core.
      expect(body).toMatch(/^process_cpu_seconds_total /m);
      expect(elapsed).toBeLessThan(METRICS_SCRAPE_BUDGET_MS);
    });
  });

  describe('Prometheus container', () => {
    it('is scraping both gateway and worker targets and reporting them up', async () => {
      type TargetsResponse = {
        data: {
          activeTargets: Array<{ labels: { job: string; service?: string }; health: string }>;
        };
      };

      const targets = await fetchJson<TargetsResponse>(
        `${PROMETHEUS_URL}/api/v1/targets?state=active`,
      );
      const byJob = new Map(targets.data.activeTargets.map((t) => [t.labels.job, t.health]));

      expect(byJob.get('gateway')).toBe('up');
      expect(byJob.get('worker')).toBe('up');
    });

    it('loaded both rule files with the expected number of rules', async () => {
      type RulesResponse = {
        data: {
          groups: Array<{
            file: string;
            name: string;
            rules: Array<{ name: string; type: string }>;
          }>;
        };
      };

      const rules = await fetchJson<RulesResponse>(`${PROMETHEUS_URL}/api/v1/rules`);
      const fileNames = new Set(rules.data.groups.map((g) => g.file.split('/').pop()));
      expect(fileNames).toContain('gateway.yaml');
      expect(fileNames).toContain('worker.yaml');

      const totalRules = rules.data.groups.reduce((sum, g) => sum + g.rules.length, 0);
      // 8 gateway rules + 6 worker rules — drift means someone
      // added/removed an alert without updating §11.5.
      expect(totalRules).toBe(14);
    });

    it('every alert rule expression evaluates without parse errors', async () => {
      // Prometheus tags rules with `health: ok | err | unknown`.
      // `err` means the expression returned an error during evaluation
      // — a typo that promtool's static check missed (e.g. a label
      // that doesn't exist anywhere in the series set).
      type RulesResponse = {
        data: { groups: Array<{ rules: Array<{ name: string; health: string }> }> };
      };
      const rules = await fetchJson<RulesResponse>(`${PROMETHEUS_URL}/api/v1/rules`);
      const broken = rules.data.groups.flatMap((g) => g.rules).filter((r) => r.health === 'err');
      expect(broken).toEqual([]);
    });
  });

  describe('Grafana container', () => {
    it('provisioned all 5 dashboards', async () => {
      type SearchResult = Array<{ title: string; type: string; uri: string }>;
      const dashboards = await fetchJson<SearchResult>(`${GRAFANA_URL}/api/search?type=dash-db`);
      const titles = dashboards.map((d) => d.title);

      // §11.4 dashboard inventory. Changing this set requires §11.4
      // edit + a closure-doc entry.
      expect(titles).toEqual(
        expect.arrayContaining([
          'Gateway Overview',
          'Worker Overview',
          'Billing & Pricing',
          'Stats API',
          'Provider — fal',
        ]),
      );
    });

    it('Prometheus datasource is reachable from Grafana with the pinned UID', async () => {
      // The pinned UID `ai-gateway-prom` is referenced by every
      // dashboard panel. If the provisioner generated a different
      // UID (e.g. user dropped it from datasource yaml) every panel
      // would show "Datasource not found" — this catches that.
      type DatasourceProxy = { status: string };
      const res = await fetch(
        `${GRAFANA_URL}/api/datasources/proxy/uid/ai-gateway-prom/api/v1/query?query=up`,
        { signal: AbortSignal.timeout(3000) },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as DatasourceProxy;
      expect(body.status).toBe('success');
    });
  });

  describe('Alertmanager container', () => {
    it('loaded the routes config with the expected receivers', async () => {
      type StatusResponse = { config: { original: string } };
      const status = await fetchJson<StatusResponse>(`${ALERTMANAGER_URL}/api/v2/status`);
      // The 4 receivers from routes.yaml — `default-warning`,
      // `pagerduty-critical`, `slack-ops`, `slack-dev-alerts`. We
      // grep the raw yaml rather than re-parse because Alertmanager
      // returns it untouched.
      expect(status.config.original).toContain('default-warning');
      expect(status.config.original).toContain('pagerduty-critical');
      expect(status.config.original).toContain('slack-ops');
      expect(status.config.original).toContain('slack-dev-alerts');
    });

    it('synthetic alert fires end-to-end through the v2 API', async () => {
      // POST a synthetic alert and verify Alertmanager accepts +
      // surfaces it in /api/v2/alerts. This exercises the route +
      // receiver matchers without poisoning Prometheus state.
      const startsAt = new Date().toISOString();
      const endsAt = new Date(Date.now() + 60_000).toISOString();
      const synthetic = [
        {
          labels: {
            alertname: 'observability_stack_e2e_synthetic',
            severity: 'warning',
            service: 'gateway',
            environment: 'dev',
          },
          annotations: {
            summary: 'C15 live e2e synthetic alert',
            description: 'POSTed by observability-stack.live.test.ts. Auto-resolves in 60s.',
          },
          startsAt,
          endsAt,
        },
      ];
      const postRes = await fetch(`${ALERTMANAGER_URL}/api/v2/alerts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(synthetic),
        signal: AbortSignal.timeout(3000),
      });
      expect(postRes.status).toBe(200);

      // Eventual consistency: Alertmanager batches incoming alerts
      // through `group_wait` before exposing them on the API. The
      // dev-slack route has `group_wait: 1m` — wait up to ~2 s with
      // a retry loop to catch the alert as soon as it lands.
      let foundActive = false;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        type ActiveAlerts = Array<{ labels: { alertname?: string } }>;
        const active = await fetchJson<ActiveAlerts>(
          `${ALERTMANAGER_URL}/api/v2/alerts?active=true`,
        );
        if (active.some((a) => a.labels.alertname === 'observability_stack_e2e_synthetic')) {
          foundActive = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(foundActive).toBe(true);
    });
  });
});

// Synthetic alert auto-resolves via its endsAt 60 s after POST. We do
// NOT call DELETE — there is no Alertmanager endpoint to retract a
// posted alert, only `endsAt` in the past. The 60 s self-expiry keeps
// the test loop idempotent.
