/**
 * DTOs for the admin usage export (`GET /v1/admin/usage`).
 *
 * snake_case on the wire, matching the `/v1/stats/me` convention
 * (ARCHITECTURE.md §6.6 decision D) — this is a sibling read API, not a
 * new dialect. Money is always a Decimal STRING, never a JS number: the
 * figures are summed with Decimal.js and a float round-trip would lose
 * cents at scale.
 */

/** Per-model breakdown inside one project. */
export interface UsageModelEntry {
  readonly provider: string;
  readonly model: string;
  readonly request_count: number;
  readonly completed_count: number;
  readonly failed_count: number;
  readonly timeout_count: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  /** Our price-table figure (`request_events.cost_usd`). */
  readonly table_priced_usd: string;
  /** The provider's own charge (`request_billing`). */
  readonly provider_reported_usd: string;
  /** `table_priced_usd + provider_reported_usd`. */
  readonly total_usd: string;
}

export interface UsageCost {
  /**
   * Summed from OUR pricing table at terminal time. In practice this is
   * the Gemini chat path — chat is synchronous, so there is nothing to
   * bill afterwards and the two-rate token price is the only figure that
   * exists. `ops/pricing/` ships one CSV, `gemini.csv`.
   */
  readonly table_priced_usd: string;
  /**
   * Summed from what the PROVIDER charged: fal's billing-events API via
   * the billing-sync cron, Pika's charge reported inline on the terminal
   * job read. Authoritative for queue traffic.
   */
  readonly provider_reported_usd: string;
  /**
   * The two added. They are complementary, not overlapping — a request
   * is priced by one mechanism or the other, never both — so the sum is
   * total spend rather than a double count. See `UsageRepo`'s JSDoc for
   * why this is computed from two separate aggregates and never a JOIN.
   */
  readonly total_usd: string;
}

export interface UsageRequests {
  readonly total: number;
  readonly completed: number;
  readonly failed: number;
  readonly timeout: number;
  /**
   * Approximate count of terminal requests carrying NEITHER a price-table
   * cost NOR a provider charge in this window.
   *
   * APPROXIMATE, and deliberately so: it is
   * `sum(is_unpriced) - sum(charged_count)` per project, not a per-request
   * set difference. An exact figure would need to match each event row to
   * its charge row — i.e. the JOIN that `UsageRepo` exists to avoid,
   * because that join double-counts money. Treating an over-count of a
   * diagnostic counter as cheaper than an over-count of spend is the
   * trade being made here.
   *
   * It can therefore under-report when a project mixes priced chat with
   * charged queue traffic in the same window. Use it as a "should I go
   * look" signal, not as a number to reconcile against.
   *
   * Not the same as free either: a fal charge that has not settled yet
   * (billing-sync lags ~5 min and fal itself can take hours) counts here
   * until it does.
   */
  readonly uncosted: number;
}

export interface UsageProjectEntry {
  readonly project_id: string;
  readonly project_name: string;
  /** NULL for backend-only tenants — they have no Firebase app. */
  readonly firebase_aud: string | null;
  readonly status: 'active' | 'disabled';
  readonly requests: UsageRequests;
  readonly cost: UsageCost;
  readonly by_model: readonly UsageModelEntry[];
}

export interface UsageWindow {
  /** Inclusive, UTC, ISO-8601. */
  readonly from: string;
  /** Exclusive, UTC, ISO-8601 — half-open, per §6.6 / §8.4. */
  readonly to: string;
  /**
   * Which timestamp each side of the cost was filtered on. Surfaced
   * rather than hidden because they are not the same instant: request
   * counts and our price-table cost come from `request_events.ts` (when
   * we saw the request go terminal), while the provider's charge comes
   * from `request_billing.billed_ts` (when the provider recorded it).
   * A request made at 23:59 can carry a charge stamped the next day, so
   * a single-day window can show requests whose charge lands in the
   * next one. Widen the window or re-run later to settle it.
   */
  readonly events_filtered_on: 'request_events.ts';
  readonly charges_filtered_on: 'request_billing.billed_ts';
}

/**
 * Spend found in ClickHouse under a `project_id` that no longer exists in
 * Postgres — the `projects` row was deleted while its analytics history
 * remained (ClickHouse is the long-term store; `requests` can be pruned).
 *
 * Present ONLY when such rows exist. It is reported separately rather than
 * folded into `totals` so that `totals` always equals the sum of
 * `projects[]` — arithmetic a consumer can check. But it is reported,
 * because the money was real, and a reconciliation against the provider's
 * own ledger would otherwise show an unexplained gap.
 */
export interface UsageOrphans {
  readonly project_ids: readonly string[];
  readonly cost: UsageCost;
}

export interface UsageResponse {
  readonly window: UsageWindow;
  readonly projects: readonly UsageProjectEntry[];
  /** Sum over `projects[]` exactly. Excludes `orphaned` — see there. */
  readonly totals: UsageCost;
  readonly orphaned?: UsageOrphans;
  /**
   * What this dataset structurally CANNOT report, stated in the payload
   * so a consumer does not read absence as zero. Rejections that never
   * reach ClickHouse: failed auth (401), rate-limit (429) and
   * route-level body validation (400) are refused by Fastify plugins
   * that have no stats-buffer, so they exist only in the gateway logs.
   */
  readonly coverage: {
    readonly excludes: readonly string[];
  };
}
