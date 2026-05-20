/**
 * Converts an ISO-8601 UTC timestamp into the
 * `YYYY-MM-DD HH:MM:SS.sss` form that ClickHouse `DateTime64(3)`
 * parses natively without `parseDateTime64BestEffort`.
 *
 * Input is either a `Date` or a pre-stringified ISO. We keep the
 * conversion explicit so we never accidentally feed CH a value
 * with a `T` separator or trailing `Z` — both of which would
 * require best-effort parsing on the CH side, and silently drop
 * fractional precision on some CH versions.
 *
 * Shared between `stats/writer.ts` (INSERT path) and
 * `repositories/stats-repo.ts` (SELECT bind values) so the
 * round-trip uses identical formatting.
 */
export function toClickHouseTimestamp(value: Date | string): string {
  const iso = typeof value === 'string' ? value : value.toISOString();
  return iso.replace('T', ' ').replace(/Z$/, '');
}
