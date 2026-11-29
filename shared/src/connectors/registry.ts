import type { RunContext } from '../context';
import type { SignalInput } from '../signals';
import { j, type Q } from '../db';

/**
 * Pluggable connector registry (spec §8.4). Adding a source = registering a Connector; the dashboard
 * renders whatever metadata is synced to the `connectors` table, so its core never changes.
 */
export interface ConnectorMeta {
  id: string;
  kind: 'search_data' | 'analytics' | 'crawl' | 'performance' | 'events' | 'crm' | 'competitor' | 'owner_input' | 'synthetic' | string;
  description: string;
  auth: { type: 'none' | 'google_service_account' | 'api_key' | 'owner_session'; env: string[] };
  rate_limit: string;
  licensing: string;
  cost_estimate: string;
  freshness: string;
  cadence: 'daily' | 'weekly' | 'on_demand';
}

export interface CollectResult {
  signals?: SignalInput[];
  latestDataDate?: string | null;
  message?: string;
}

export interface Connector {
  meta: ConnectorMeta;
  /** null = ready; otherwise the human-readable blocker (missing credentials, not configured, ...). */
  blocker(ctx: RunContext): string | null;
  collect(ctx: RunContext): Promise<CollectResult>;
}

const registry = new Map<string, Connector>();

export function registerConnector(c: Connector) {
  if (!/^[a-z][a-z0-9_]{1,40}$/.test(c.meta.id)) throw new Error(`invalid connector id ${c.meta.id}`);
  registry.set(c.meta.id, c);
}
export const getConnector = (id: string) => registry.get(id);
export const listConnectors = () => [...registry.values()];

export async function syncConnectorRegistry(q: Q) {
  for (const c of registry.values()) {
    await q.query('insert into connectors (id, metadata, synced_at) values ($1, $2::jsonb, now()) on conflict (id) do update set metadata = excluded.metadata, synced_at = now()',
      [c.meta.id, j(c.meta)]);
  }
}
