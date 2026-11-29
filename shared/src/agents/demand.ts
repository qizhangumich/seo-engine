import type { RunContext } from '../context';
import { readProjectYaml } from '../config';
import { upsertKeyword } from '../repo';
import { normalizeKeyword } from '../text';

/**
 * Demand Intelligence agent (spec §5.2, §5.3). Maintains the keyword universe from three sources:
 * owner seeds, catalog-derived candidates (hypotheses), and observed GSC queries (measured).
 */
export async function syncSeedKeywords(ctx: RunContext) {
  const doc = readProjectYaml<{ keywords?: { keyword: string; language: 'en' | 'ar'; country?: string; context?: string }[] }>(ctx.projectId, 'data/seed_keywords.yaml', ctx.root);
  let created = 0;
  for (const k of doc?.keywords ?? []) {
    const r = await upsertKeyword(ctx.db, ctx.projectId, { ...k, source: 'owner' }, 'seed:instruction', ctx.config.lexicon);
    if (r.created) created++;
  }
  return { created };
}

/** Candidates from what the public catalog shows. Status "proposed": a hypothesis until measured. */
export async function syncCatalogKeywords(ctx: RunContext, cap = 50) {
  const brandEn = ctx.config.product_focus ?? ctx.config.brand_name;
  const brandAr = ctx.config.lexicon.brand_terms.find((t) => /[؀-ۿ]/.test(t)) ?? null;
  const rows = await ctx.db.query<{ url: string; locale: string | null; reference: string | null; collection: string | null }>(
    'select url, locale, reference, collection from catalog_public where project_id = $1 order by url', [ctx.projectId]);
  const hub = (locale: string) => `${new URL(ctx.config.site_url).origin}/${locale}/watches`;
  const note = ctx.config.catalog.verified_inventory ? 'catalog-derived' : 'catalog-derived; public catalog not verified (preview/demo data)';
  let created = 0, n = 0;
  const collections = new Set(rows.filter((r) => r.locale === 'en' && r.collection).map((r) => r.collection!));
  for (const c of collections) {
    if (n++ >= cap) break;
    created += +(await upsertKeyword(ctx.db, ctx.projectId, { keyword: `${brandEn} ${c}`, language: 'en', target_url: hub('en'), source: 'agent_rule', context: note }, 'agent:demand', ctx.config.lexicon)).created;
    if (brandAr) created += +(await upsertKeyword(ctx.db, ctx.projectId, { keyword: `${brandAr} ${c}`, language: 'ar', target_url: hub('ar'), source: 'agent_rule', context: note }, 'agent:demand', ctx.config.lexicon)).created;
  }
  for (const r of rows.filter((x) => x.locale === 'en' && x.reference)) {
    if (n++ >= cap) break;
    created += +(await upsertKeyword(ctx.db, ctx.projectId, { keyword: `${brandEn} ${r.reference}`, language: 'en', target_url: r.url, source: 'agent_rule', context: note }, 'agent:demand', ctx.config.lexicon)).created;
  }
  return { created };
}

/** Observed queries enter as measured keywords (source gsc_observed). */
export async function syncObservedQueries(ctx: RunContext, minImpressions = 5) {
  const rows = await ctx.db.query<{ query: string; impressions: number; page: string }>(
    `select query, sum(impressions)::int as impressions, (array_agg(page order by impressions desc))[1] as page
       from gsc_rows where project_id = $1 and date > (select max(date) from gsc_rows where project_id = $1) - 28
      group by query having sum(impressions) >= $2 order by 2 desc limit 2000`, [ctx.projectId, minImpressions]);
  let created = 0;
  for (const r of rows) {
    if (normalizeKeyword(r.query).length < 2) continue;
    const res = await upsertKeyword(ctx.db, ctx.projectId, { keyword: r.query.slice(0, 120), target_url: r.page, source: 'gsc_observed', context: 'observed in Search Console' }, 'agent:demand', ctx.config.lexicon);
    if (res.created) created++;
  }
  return { created, observed: rows.length };
}
