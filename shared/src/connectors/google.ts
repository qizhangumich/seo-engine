import { createSign } from 'node:crypto';
import type { RunContext } from '../context';
import { daysAgo } from '../context';
import { countryFromGsc, countryFromName } from '../text';
import type { Connector } from './registry';
import { withRetry } from '../http';

/**
 * Google service-account auth (JWT bearer flow) without extra dependencies. The key lives only in
 * GitHub Actions secrets (GOOGLE_SERVICE_ACCOUNT_JSON, raw or base64). Read-only scopes.
 */
const SCOPES = ['https://www.googleapis.com/auth/webmasters.readonly', 'https://www.googleapis.com/auth/analytics.readonly'];

function serviceAccount(env: RunContext['env']): { client_email: string; private_key: string } | null {
  const raw = env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
  const sa = JSON.parse(text);
  return sa.client_email && sa.private_key ? sa : null;
}

const tokenCache = new Map<string, { token: string; exp: number }>();
export async function googleToken(ctx: RunContext): Promise<string> {
  const sa = serviceAccount(ctx.env);
  if (!sa) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON missing');
  const cached = tokenCache.get(sa.client_email);
  if (cached && cached.exp > Date.now() + 60_000) return cached.token;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: sa.client_email, scope: SCOPES.join(' '), aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const sig = createSign('RSA-SHA256').update(unsigned).sign(sa.private_key).toString('base64url');
  const res = await ctx.fetch('https://oauth2.googleapis.com/token', {
    signal: AbortSignal.timeout(30_000),
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
  });
  if (!res.ok) throw new Error(`google token exchange failed: HTTP ${res.status}`);
  const body = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache.set(sa.client_email, { token: body.access_token, exp: Date.now() + body.expires_in * 1000 });
  return body.access_token;
}

async function gpost<T>(ctx: RunContext, url: string, body: unknown): Promise<T> {
  const token = await googleToken(ctx);
  return withRetry(async () => {
    const res = await ctx.fetch(url, { signal: AbortSignal.timeout(60_000), method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (res.status === 429 || res.status >= 500) throw Object.assign(new Error(`HTTP ${res.status}`), { retryable: true });
    if (!res.ok) throw new Error(`Google API ${new URL(url).pathname}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as T;
  });
}

// ---------------------------------------------------------------- Search Console: Search Analytics
export const gscConnector: Connector = {
  meta: {
    id: 'gsc', kind: 'search_data', description: 'Google Search Console Search Analytics (query/page/country/device/date) and sampled URL Inspection',
    auth: { type: 'google_service_account', env: ['GOOGLE_SERVICE_ACCOUNT_JSON'] }, rate_limit: 'Search Analytics 1,200 QPM; URL Inspection 2,000/day per property',
    licensing: 'First-party data of a verified property', cost_estimate: 'free', freshness: 'typically 2-3 days behind; some queries anonymized', cadence: 'daily',
  },
  blocker(ctx) {
    if (!ctx.config.connectors.gsc.enabled) return 'disabled in config';
    if (!ctx.config.connectors.gsc.property) return 'Search Console property not configured (owner must verify ownership first)';
    if (!serviceAccount(ctx.env)) return 'GOOGLE_SERVICE_ACCOUNT_JSON secret not set';
    return null;
  },
  async collect(ctx) {
    const property = ctx.config.connectors.gsc.property!;
    const [last] = await ctx.db.query<{ d: string | null }>('select max(date)::text as d from gsc_rows where project_id = $1', [ctx.projectId]);
    // re-fetch the last 3 days each run (data finalizes late); backfill on first run
    const start = last?.d ? new Date(new Date(last.d).getTime() - 3 * 86_400_000).toISOString().slice(0, 10) : daysAgo(ctx, ctx.config.connectors.gsc.backfill_days);
    const end = daysAgo(ctx, 1);
    let startRow = 0, total = 0, latest: string | null = null;
    for (;;) {
      const r = await gpost<{ rows?: { keys: string[]; clicks: number; impressions: number; position: number }[] }>(ctx,
        `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}/searchAnalytics/query`,
        { startDate: start, endDate: end, dimensions: ['date', 'query', 'page', 'country', 'device'], rowLimit: 25000, startRow, dataState: 'all' });
      const rows = r.rows ?? [];
      await ctx.db.tx(async (q) => {
        for (const row of rows) {
          const [date, query, page, country, device] = row.keys;
          latest = !latest || date > latest ? date : latest;
          await q.query(
            `insert into gsc_rows (project_id, date, query, page, country, device, clicks, impressions, position) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             on conflict (project_id, date, query, page, country, device) do update set clicks = excluded.clicks, impressions = excluded.impressions, position = excluded.position`,
            [ctx.projectId, date, query, page, countryFromGsc(country), device.toLowerCase(), row.clicks, row.impressions, row.position]);
        }
      });
      total += rows.length;
      if (rows.length < 25000) break;
      startRow += rows.length;
    }
    return { latestDataDate: latest, message: `${total} rows ${start}..${end}` };
  },
};

/** Weekly sampled URL Inspection. A sample never proves complete index coverage. */
export async function inspectSample(ctx: RunContext, urls: string[]) {
  const property = ctx.config.connectors.gsc.property;
  if (!property || !serviceAccount(ctx.env)) return { inspected: 0, skipped: 'gsc not configured' };
  let inspected = 0;
  for (const url of urls.slice(0, ctx.config.connectors.gsc.inspect_sample)) {
    const r = await gpost<{ inspectionResult?: { indexStatusResult?: { verdict?: string; coverageState?: string; googleCanonical?: string; lastCrawlTime?: string } } }>(ctx,
      'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect', { inspectionUrl: url, siteUrl: property, languageCode: 'en-US' });
    const s = r.inspectionResult?.indexStatusResult ?? {};
    await ctx.db.query(
      `insert into index_samples (project_id, url, checked_on, verdict, coverage_state, google_canonical, last_crawl_time) values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (project_id, url, checked_on) do update set verdict = excluded.verdict, coverage_state = excluded.coverage_state`,
      [ctx.projectId, url, ctx.now.toISOString().slice(0, 10), s.verdict ?? null, s.coverageState ?? null, s.googleCanonical ?? null, s.lastCrawlTime ?? null]);
    inspected++;
  }
  return { inspected };
}

// ---------------------------------------------------------------- GA4 Data API
interface Ga4Report { rows?: { dimensionValues: { value: string }[]; metricValues: { value: string }[] }[] }

export const ga4Connector: Connector = {
  meta: {
    id: 'ga4', kind: 'analytics', description: 'GA4 Data API: organic sessions and WhatsApp-click / reservation events by landing page, country, device',
    auth: { type: 'google_service_account', env: ['GOOGLE_SERVICE_ACCOUNT_JSON', 'GA4_PROPERTY_ID_<PROJECT>'] }, rate_limit: 'GA4 core tokens: 200k/day per property',
    licensing: 'First-party analytics; no personal identifiers collected', cost_estimate: 'free (standard GA4)', freshness: 'same day partial; final within ~48h', cadence: 'daily',
  },
  blocker(ctx) {
    const c = ctx.config.connectors.ga4;
    if (!c.enabled) return 'disabled in config';
    if (!ctx.env[c.property_id_env]) return `${c.property_id_env} not set (GA4 property not created/approved yet)`;
    if (!serviceAccount(ctx.env)) return 'GOOGLE_SERVICE_ACCOUNT_JSON secret not set';
    return null;
  },
  async collect(ctx) {
    const c = ctx.config.connectors.ga4;
    const prop = ctx.env[c.property_id_env]!;
    const url = `https://analyticsdata.googleapis.com/v1beta/properties/${encodeURIComponent(prop)}:runReport`;
    const dateRanges = [{ startDate: daysAgo(ctx, 30), endDate: 'yesterday' }];
    const dims = [{ name: 'date' }, { name: 'landingPage' }, { name: 'country' }, { name: 'deviceCategory' }];
    const organic = { filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { value: 'Organic Search' } } };
    const sessions = await gpost<Ga4Report>(ctx, url, { dateRanges, dimensions: dims, metrics: [{ name: 'sessions' }], dimensionFilter: organic, limit: 100000 });
    const events = await gpost<Ga4Report>(ctx, url, {
      dateRanges, dimensions: [...dims, { name: 'eventName' }], metrics: [{ name: 'eventCount' }], limit: 100000,
      dimensionFilter: { andGroup: { expressions: [organic, { filter: { fieldName: 'eventName', inListFilter: { values: [c.whatsapp_event, c.reservation_event] } } }] } },
    });
    const key = (d: string[]) => d.slice(0, 4).join('|');
    const acc = new Map<string, { s: number | null; w: number; r: number; d: string[] }>();
    for (const row of sessions.rows ?? []) {
      const d = row.dimensionValues.map((x) => x.value);
      acc.set(key(d), { s: Number(row.metricValues[0].value), w: 0, r: 0, d });
    }
    for (const row of events.rows ?? []) {
      const d = row.dimensionValues.map((x) => x.value);
      const a = acc.get(key(d)) ?? { s: null, w: 0, r: 0, d };
      if (d[4] === c.whatsapp_event) a.w += Number(row.metricValues[0].value); else a.r += Number(row.metricValues[0].value);
      acc.set(key(d), a);
    }
    let latest: string | null = null;
    await ctx.db.tx(async (q) => {
      for (const a of acc.values()) {
        const date = `${a.d[0].slice(0, 4)}-${a.d[0].slice(4, 6)}-${a.d[0].slice(6, 8)}`;
        latest = !latest || date > latest ? date : latest;
        await q.query(
          `insert into ga4_daily (project_id, date, landing_page, country, device, organic_sessions, whatsapp_clicks, reservations) values ($1,$2,$3,$4,$5,$6,$7,$8)
           on conflict (project_id, date, landing_page, country, device) do update set organic_sessions = excluded.organic_sessions,
             whatsapp_clicks = excluded.whatsapp_clicks, reservations = excluded.reservations`,
          [ctx.projectId, date, a.d[1], countryFromName(a.d[2]), a.d[3], a.s, a.w, a.r]);
      }
    });
    return { latestDataDate: latest, message: `${acc.size} GA4 rows` };
  },
};

// ---------------------------------------------------------------- PageSpeed Insights (Lighthouse, mobile)
export const pagespeedConnector: Connector = {
  meta: {
    id: 'pagespeed', kind: 'performance', description: 'PageSpeed Insights v5 (Lighthouse mobile performance) on a small URL sample',
    auth: { type: 'api_key', env: ['PAGESPEED_API_KEY (optional)'] }, rate_limit: 'keyless quota is low; key gives 25k/day',
    licensing: 'Google API terms', cost_estimate: 'free', freshness: 'lab data at run time', cadence: 'weekly',
  },
  blocker(ctx) { return ctx.config.connectors.pagespeed.enabled ? null : 'disabled in config'; },
  async collect(ctx) {
    const pages = await ctx.db.query<{ url: string }>(
      `select distinct on (page_type) url from page_audits pa join runs r on r.id = pa.run_id
        where pa.project_id = $1 and pa.status = 200 order by page_type, r.started_at desc`, [ctx.projectId]);
    let n = 0;
    for (const { url } of pages.slice(0, ctx.config.connectors.pagespeed.sample)) {
      const u = new URL('https://www.googleapis.com/pagespeedonline/v5/runPagespeed');
      u.searchParams.set('url', url); u.searchParams.set('strategy', 'mobile'); u.searchParams.set('category', 'performance');
      if (ctx.env.PAGESPEED_API_KEY) u.searchParams.set('key', ctx.env.PAGESPEED_API_KEY);
      const res = await withRetry(async () => {
        const r = await ctx.fetch(u, { signal: AbortSignal.timeout(90_000) });
        if (r.status === 429 || r.status >= 500) throw Object.assign(new Error(`HTTP ${r.status}`), { retryable: true });
        if (!r.ok) throw new Error(`PageSpeed HTTP ${r.status}`);
        return r.json() as Promise<{ lighthouseResult?: { categories?: { performance?: { score?: number } }; audits?: Record<string, { numericValue?: number }> } }>;
      });
      const lh = res.lighthouseResult;
      await ctx.db.query(
        `insert into perf_audits (project_id, url, checked_on, strategy, score, lcp_ms, cls, tbt_ms) values ($1,$2,$3,'mobile',$4,$5,$6,$7)
         on conflict (project_id, url, checked_on, strategy) do update set score = excluded.score, lcp_ms = excluded.lcp_ms, cls = excluded.cls, tbt_ms = excluded.tbt_ms`,
        [ctx.projectId, url, ctx.now.toISOString().slice(0, 10), lh?.categories?.performance?.score ?? null,
          lh?.audits?.['largest-contentful-paint']?.numericValue ?? null, lh?.audits?.['cumulative-layout-shift']?.numericValue ?? null,
          lh?.audits?.['total-blocking-time']?.numericValue ?? null]);
      n++;
    }
    return { latestDataDate: ctx.now.toISOString().slice(0, 10), message: `${n} URLs measured` };
  },
};
