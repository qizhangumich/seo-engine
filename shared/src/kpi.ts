import type { Q } from './db';
import { isoDate, isoTime, num } from './db';
import type { MetricDef, ProjectConfig } from './config';
import { gscTotals, pctChange } from './metrics';
import { normalizeKeyword, isHighIntent } from './text';
import { freshnessOf, type Freshness } from './freshness';

export interface KpiValue {
  def: MetricDef;
  level: 'north_star' | 'primary' | 'leading' | 'diagnostic' | 'guardrail';
  value: number | null;
  previous: number | null;
  change: number | null;
  unit: 'count' | 'ratio' | 'position' | 'usd' | 'currency';
  window: string | null;
  dataThrough: string | null;
  state: 'measured' | 'unknown' | 'stale';
  reason: string | null;
}

/**
 * KPI hierarchy computed from the project's own configuration (spec §8.4). Each KPI declares its
 * formula and source in config; calculators exist per metric id. Anything not computable from real
 * data is reported as UNKNOWN with a reason — never as zero, and a click is never treated as a sale.
 */
export async function computeKpis(q: Q, projectId: string, cfg: ProjectConfig, now = new Date()): Promise<KpiValue[]> {
  const status = new Map((await q.query<{ connector: string; enabled: boolean; status: string; last_success_at: unknown; latest_data_date: unknown }>(
    'select * from connector_status where project_id = $1', [projectId])).map((s) => [s.connector, s]));
  const fresh = (c: string): Freshness => {
    const s = status.get(c);
    if (!s) return 'missing';
    return freshnessOf({ connector: c, enabled: s.enabled, status: s.status, last_success_at: isoTime(s.last_success_at), latest_data_date: isoDate(s.latest_data_date) }, cfg.thresholds.stale_after_days[c], now).state;
  };
  const [g] = await q.query<{ d: unknown }>('select max(date) as d from gsc_rows where project_id = $1', [projectId]);
  const gscThrough = isoDate(g?.d);
  const [ga] = await q.query<{ d: unknown }>('select max(date) as d from ga4_daily where project_id = $1', [projectId]);
  const gaThrough = isoDate(ga?.d);
  const leads = await q.query<{ period_start: unknown; period_end: unknown; qualified_inquiries: number | null; orders: number | null; contribution_profit: unknown; currency: string | null }>(
    'select * from lead_aggregates where project_id = $1 order by period_end desc limit 2', [projectId]);
  const [issues] = await q.query<{ n: number | null; through: unknown }>(
    `select count(*) filter (where severity in ('blocker', 'error'))::int as n, max(r.started_at) as through from site_issues si join runs r on r.id = si.run_id
      where si.run_id = (select id from runs where project_id = $1 and kind = 'daily' and status in ('succeeded', 'partial') order by started_at desc limit 1)`, [projectId]);
  const [eligible] = await q.query<{ n: number | null }>(
    `select count(*)::int as n from page_audits where run_id = (select id from runs where project_id = $1 and kind = 'daily' and status in ('succeeded', 'partial') order by started_at desc limit 1)
       and status = 200 and not (issues ? 'noindex') and page_type <> 'account'`, [projectId]);
  const crawlRan = Boolean(issues?.through);
  const robotsBlocked = crawlRan && (await q.query(`select 1 from site_issues where code = 'robots_disallow_all' and run_id = (select id from runs where project_id = $1 and kind = 'daily' and status in ('succeeded','partial') order by started_at desc limit 1)`, [projectId])).length > 0;
  const [ai] = await q.query<{ usd: unknown }>("select coalesce(sum(cost_usd), 0) as usd from ai_usage where project_id = $1 and at >= date_trunc('month', $2::date)", [projectId, now.toISOString().slice(0, 10)]);

  let highIntent: Set<string> | null = null;
  const keywordsIntent = async () => {
    if (highIntent) return highIntent;
    const rows = await q.query<{ query: string }>('select distinct query from gsc_rows where project_id = $1', [projectId]);
    const { classifyIntent } = await import('./text');
    highIntent = new Set(rows.filter((r) => isHighIntent(classifyIntent(r.query, cfg.lexicon).intent)).map((r) => normalizeKeyword(r.query)));
    return highIntent;
  };

  const unknown = (reason: string) => ({ value: null, previous: null, change: null, window: null, dataThrough: null, state: 'unknown' as const, reason });
  const measured = (value: number | null, previous: number | null, window: string, through: string | null, src: string) => ({
    value, previous, change: pctChange(value, previous), window, dataThrough: through, state: fresh(src) === 'stale' ? ('stale' as const) : ('measured' as const),
    reason: fresh(src) === 'stale' ? `data older than ${cfg.thresholds.stale_after_days[src] ?? '?'} days` : null,
  });

  async function calc(def: MetricDef): Promise<Omit<KpiValue, 'def' | 'level' | 'unit'>> {
    switch (def.id) {
      case 'seo_contribution_profit': {
        const l = leads[0];
        if (!l || num(l.contribution_profit) == null) return unknown('No contribution-profit data: CRM/manual aggregates not entered. Clicks are never treated as sales.');
        return measured(num(l.contribution_profit), num(leads[1]?.contribution_profit), `${isoDate(l.period_start)}..${isoDate(l.period_end)}`, isoDate(l.period_end), 'crm_manual');
      }
      case 'qualified_inquiries_week': {
        const l = leads[0];
        if (!l || l.qualified_inquiries == null) return unknown('No qualified-inquiry data yet: enter weekly aggregates (owner-confirmed definition pending).');
        return measured(l.qualified_inquiries, leads[1]?.qualified_inquiries ?? null, `${isoDate(l.period_start)}..${isoDate(l.period_end)}`, isoDate(l.period_end), 'crm_manual');
      }
      case 'qualified_inquiry_rate': {
        const l = leads[0];
        if (!l || l.qualified_inquiries == null || !gaThrough) return unknown('Needs both qualified-inquiry aggregates and GA4 WhatsApp-click data.');
        const [w] = await q.query<{ n: number }>('select coalesce(sum(whatsapp_clicks), 0)::int as n from ga4_daily where project_id = $1 and date between $2 and $3', [projectId, isoDate(l.period_start), isoDate(l.period_end)]);
        return w.n ? measured(l.qualified_inquiries / w.n, null, `${isoDate(l.period_start)}..${isoDate(l.period_end)}`, isoDate(l.period_end), 'crm_manual') : unknown('No organic WhatsApp clicks recorded in the period.');
      }
      case 'whatsapp_clicks_organic': {
        if (!gaThrough) return unknown('GA4 not connected (property and whatsapp_click event pending owner approval).');
        const cur = await q.query<{ n: number }>("select coalesce(sum(whatsapp_clicks), 0)::int as n from ga4_daily where project_id = $1 and date > $2::date - 7 and date <= $2::date", [projectId, gaThrough]);
        const prev = await q.query<{ n: number }>("select coalesce(sum(whatsapp_clicks), 0)::int as n from ga4_daily where project_id = $1 and date > $2::date - 14 and date <= $2::date - 7", [projectId, gaThrough]);
        return measured(cur[0].n, prev[0].n, '7d vs prior 7d', gaThrough, 'ga4');
      }
      case 'high_intent_clicks':
      case 'impressions':
      case 'ctr':
      case 'avg_position': {
        if (!gscThrough) return unknown(robotsBlocked ? 'No Search Console data: site is not indexable (preview) and the GSC property is not connected.' : 'Search Console not connected yet.');
        const filter = def.id === 'high_intent_clicks' ? await keywordsIntent() : undefined;
        const cur = await gscTotals(q, projectId, gscThrough, 28, 0, filter);
        const prev = await gscTotals(q, projectId, gscThrough, 28, 28, filter);
        const pick = (t: typeof cur) => def.id === 'impressions' ? t.impressions : def.id === 'ctr' ? t.ctr : def.id === 'avg_position' ? t.position : t.clicks;
        return measured(pick(cur), pick(prev), '28d vs prior 28d', gscThrough, 'gsc');
      }
      case 'eligible_pages':
        if (!crawlRan) return unknown('No completed crawl yet.');
        return measured(robotsBlocked ? 0 : eligible?.n ?? 0, null, 'latest crawl', isoDate(issues?.through), 'site_crawler');
      case 'technical_errors':
        if (!crawlRan) return unknown('No completed crawl yet.');
        return measured(issues?.n ?? 0, null, 'latest crawl', isoDate(issues?.through), 'site_crawler');
      case 'ai_spend':
        return { value: num(ai.usd) ?? 0, previous: null, change: null, window: 'month to date', dataThrough: now.toISOString().slice(0, 10), state: 'measured', reason: cfg.ai.enabled ? null : 'AI disabled (no approved budget)' };
      case 'factual_accuracy': {
        const [r] = await q.query<{ n: number }>("select count(*)::int as n from actions where project_id = $1 and agent = 'content' and evidence::text like '%validation_failed%'", [projectId]);
        return { value: r.n, previous: null, change: null, window: 'all time', dataThrough: now.toISOString().slice(0, 10), state: 'measured', reason: null };
      }
      default:
        return unknown(`No calculator for metric "${def.id}" yet (defined in config: ${def.formula}).`);
    }
  }
  const unitOf = (id: string): KpiValue['unit'] => (id === 'ctr' || id.endsWith('_rate') ? 'ratio' : id === 'avg_position' ? 'position' : id === 'ai_spend' ? 'usd' : id.includes('profit') ? 'currency' : 'count');
  const out: KpiValue[] = [];
  const push = async (def: MetricDef, level: KpiValue['level']) => out.push({ def, level, unit: unitOf(def.id), ...(await calc(def)) });
  await push(cfg.kpis.north_star, 'north_star');
  await push(cfg.kpis.primary, 'primary');
  for (const d of cfg.kpis.leading) await push(d, 'leading');
  for (const d of cfg.kpis.diagnostics) await push(d, 'diagnostic');
  for (const d of cfg.kpis.guardrails) await push(d, 'guardrail');
  return out;
}
