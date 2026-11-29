export type Freshness = 'fresh' | 'stale' | 'missing' | 'disabled';

export interface ConnectorState {
  connector: string;
  enabled: boolean;
  status: string;
  last_success_at: string | null;
  latest_data_date: string | null;
}

/**
 * Data freshness per connector. "missing" = never produced data (credentials absent, never run);
 * "stale" = last data older than the project threshold. Missing data is never treated as zero.
 */
export function freshnessOf(s: ConnectorState, staleAfterDays: number | undefined, now = new Date()): { state: Freshness; ageDays: number | null } {
  if (!s.enabled) return { state: 'disabled', ageDays: null };
  const ref = s.latest_data_date ?? s.last_success_at;
  if (!ref) return { state: 'missing', ageDays: null };
  const ageDays = Math.floor((now.getTime() - new Date(ref).getTime()) / 86_400_000);
  return { state: ageDays > (staleAfterDays ?? 7) ? 'stale' : 'fresh', ageDays };
}
