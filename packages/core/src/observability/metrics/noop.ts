import type { MetricsRecorder } from './recorder.js';

/**
 * Truly silent recorder. Use in tests where the metric flow is irrelevant
 * to the assertion under test. When you DO care about metrics in a test,
 * pass a `vi.fn`-backed object satisfying MetricsRecorder so you can assert
 * on calls and labels.
 */
export const noopMetricsRecorder: MetricsRecorder = {
  inc: () => {
    /* no-op */
  },
  observe: () => {
    /* no-op */
  },
};
