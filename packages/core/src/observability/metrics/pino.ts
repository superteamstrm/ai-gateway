import type { MetricsRecorder } from './recorder.js';

/**
 * Minimal interface for the logger we depend on. Keeps @ai-gateway/core
 * agnostic to the exact pino types — any structured logger with a `debug`
 * method satisfies this.
 */
export interface MetricsLogger {
  debug(obj: Record<string, unknown>, msg?: string): void;
}

/**
 * Stage 3 production / development default. Each `inc` call becomes a
 * debug-level structured log entry with `{ metric, ...labels }`. Local
 * developers see metric activity in the gateway log stream without needing
 * Prometheus running.
 *
 * Stage 11 will provide `createPrometheusMetricsRecorder(registry)` with
 * the same `MetricsRecorder` contract; consumers do not change.
 */
export function createPinoMetricsRecorder(logger: MetricsLogger): MetricsRecorder {
  return {
    inc(name, labels) {
      logger.debug({ metric: name, ...(labels ?? {}) }, 'metric.inc');
    },
  };
}
