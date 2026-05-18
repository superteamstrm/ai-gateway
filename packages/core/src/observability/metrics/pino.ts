import type { Logger } from '../logger.js';
import type { MetricsRecorder } from './recorder.js';

/**
 * Stage 3 production / development default. Each `inc` call becomes a
 * debug-level structured log entry with `{ metric, ...labels, value }`.
 * Local developers see metric activity in the gateway log stream without
 * needing Prometheus running.
 *
 * Stage 11 will provide `createPrometheusMetricsRecorder(registry)` with
 * the same `MetricsRecorder` contract; consumers do not change.
 */
export function createPinoMetricsRecorder(logger: Logger): MetricsRecorder {
  return {
    inc(name, labels, value) {
      logger.debug({ metric: name, ...(labels ?? {}), value: value ?? 1 }, 'metric.inc');
    },
    observe(name, value, labels) {
      logger.debug({ metric: name, ...(labels ?? {}), value }, 'metric.observe');
    },
  };
}
