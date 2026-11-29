import path from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { parse } from 'yaml';
import type { Connector } from './registry';
import type { SignalInput } from '../signals';
import { projectDir } from '../config';
import { robotsAllows } from '../crawler/parse';
import { USER_AGENT } from '../http';

interface EventEntry {
  id: string; title: string; title_ar?: string; topic: string; start: string; end?: string; geography: string[];
  city?: string; city_ar?: string; event_short?: string; event_short_ar?: string; confidence: 'low' | 'medium' | 'high';
  sources: string[]; checked_on: string;
}
const ymd = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v));

/** Owner-maintained public event calendar (projects/<id>/data/events.yaml). */
export const eventCalendarConnector: Connector = {
  meta: {
    id: 'event_calendar', kind: 'events', description: 'Owner-curated public event calendar with source URLs (events are signals, not demand evidence)',
    auth: { type: 'none', env: [] }, rate_limit: 'n/a', licensing: 'public facts with cited sources', cost_estimate: 'free', freshness: 'as maintained by owner', cadence: 'daily',
  },
  blocker(ctx) {
    const c = ctx.config.connectors.event_calendar;
    if (!c.enabled) return 'disabled in config';
    return existsSync(path.join(projectDir(ctx.projectId, ctx.root), c.file)) ? null : `${c.file} not found`;
  },
  async collect(ctx) {
    const c = ctx.config.connectors.event_calendar;
    const doc = parse(readFileSync(path.join(projectDir(ctx.projectId, ctx.root), c.file), 'utf8')) as { events?: EventEntry[] };
    const today = ctx.now.toISOString().slice(0, 10);
    const horizon = new Date(ctx.now.getTime() + c.lookahead_days * 86_400_000).toISOString().slice(0, 10);
    const signals: SignalInput[] = [];
    for (const e of doc.events ?? []) {
      const start = ymd(e.start), end = ymd(e.end ?? e.start);
      if (end < today || start > horizon) continue;
      signals.push({
        connector: 'event_calendar', source_name: `event calendar: ${e.id}`, source_url: e.sources[0] ?? null, observed_at: ymd(e.checked_on),
        event_start: start, event_end: end, geography: e.geography, language: null, topic: e.topic, title: e.title,
        summary: `${e.title} (${start} to ${end})`,
        evidence: { sources: e.sources, checked_on: ymd(e.checked_on), city: e.city, city_ar: e.city_ar, event_short: e.event_short, event_short_ar: e.event_short_ar, title_ar: e.title_ar },
        confidence: e.confidence, expires_at: `${end}T23:59:59Z`,
      });
    }
    return { signals, latestDataDate: today, message: `${signals.length} upcoming events in window` };
  },
};

/** Manual CRM aggregates are entered in the dashboard; this connector only reports freshness. */
export const crmManualConnector: Connector = {
  meta: {
    id: 'crm_manual', kind: 'crm', description: 'Owner-entered weekly aggregates: qualified inquiries, orders, contribution profit (no customer records)',
    auth: { type: 'owner_session', env: [] }, rate_limit: 'n/a', licensing: 'private business data', cost_estimate: 'free', freshness: 'as entered', cadence: 'on_demand',
  },
  blocker(ctx) { return ctx.config.connectors.crm_manual.enabled ? null : 'disabled in config'; },
  async collect(ctx) {
    const [r] = await ctx.db.query<{ d: string | null }>('select max(period_end)::text as d from lead_aggregates where project_id = $1', [ctx.projectId]);
    return { latestDataDate: r?.d ?? null, message: r?.d ? `latest period ends ${r.d}` : 'no aggregates entered yet' };
  },
};

/** Owner ideas/sources typed into the dashboard enter the same signal pipeline. */
export const ownerInputConnector: Connector = {
  meta: {
    id: 'owner_input', kind: 'owner_input', description: 'Ideas, sources and notes submitted by the owner in the dashboard',
    auth: { type: 'owner_session', env: [] }, rate_limit: 'n/a', licensing: 'owner-provided', cost_estimate: 'free', freshness: 'real time', cadence: 'on_demand',
  },
  blocker: () => null,
  async collect() { return { message: 'push-based (dashboard)' }; },
};

/**
 * Permitted public competitor pages (owner-listed only). Respects robots.txt, one fetch per URL per
 * run, stores dated observations of public structure only; never bypasses access restrictions.
 */
export const competitorPagesConnector: Connector = {
  meta: {
    id: 'competitor_pages', kind: 'competitor', description: 'Dated observations of owner-listed public competitor pages (robots.txt respected)',
    auth: { type: 'none', env: [] }, rate_limit: '1 request per URL per weekly run', licensing: 'public pages; structure only, no copying', cost_estimate: 'free', freshness: 'weekly', cadence: 'weekly',
  },
  blocker(ctx) {
    const c = ctx.config.connectors.competitor_pages;
    if (!c.enabled) return 'disabled in config';
    return c.urls.length ? null : 'no permitted competitor URLs listed by owner';
  },
  async collect(ctx) {
    const signals: SignalInput[] = [];
    for (const url of ctx.config.connectors.competitor_pages.urls) {
      const u = new URL(url);
      const robots = await ctx.fetch(`${u.origin}/robots.txt`, { headers: { 'user-agent': USER_AGENT } }).then((r) => (r.ok ? r.text() : '')).catch(() => '');
      if (!robotsAllows(robots, u.pathname, USER_AGENT)) { ctx.log(`robots.txt disallows ${url}; skipped`); continue; }
      const res = await ctx.fetch(url, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) continue;
      const html = await res.text();
      const title = /<title[^>]*>([^<]{1,200})/i.exec(html)?.[1]?.trim() ?? url;
      const h2 = [...html.matchAll(/<h2[^>]*>([\s\S]{1,160}?)<\/h2>/gi)].map((m) => m[1].replace(/<[^>]+>/g, '').trim()).slice(0, 12);
      signals.push({
        connector: 'competitor_pages', source_name: u.hostname, source_url: url, observed_at: ctx.now.toISOString(), geography: [], topic: 'competitor_content',
        title: `Competitor page observed: ${title}`.slice(0, 280), summary: `Section headings: ${h2.join(' | ')}`.slice(0, 1800),
        evidence: { headings: h2, has_faq: /faq|frequently asked/i.test(html), has_price: /AED|SAR|QAR|درهم|ريال/.test(html) }, confidence: 'medium',
      });
    }
    return { signals, latestDataDate: ctx.now.toISOString().slice(0, 10) };
  },
};

/** Labelled synthetic source used by acceptance tests and demos. Never presented as live data. */
export const syntheticConnector: Connector = {
  meta: {
    id: 'synthetic_test', kind: 'synthetic', description: 'SYNTHETIC test fixtures (labelled; never shown as live results)',
    auth: { type: 'none', env: [] }, rate_limit: 'n/a', licensing: 'n/a', cost_estimate: 'free', freshness: 'n/a', cadence: 'on_demand',
  },
  blocker: (ctx) => (ctx.env.SEO_ENABLE_SYNTHETIC === 'true' ? null : 'synthetic fixtures disabled (tests only)'),
  async collect() { return { signals: [] }; },
};
