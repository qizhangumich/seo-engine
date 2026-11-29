import type { RunContext } from '../context';
import type { Connector } from '../connectors/registry';
import { crawlSite, runChecks, type SiteSnapshot } from '../crawler/audit';
import { j } from '../db';

/** Technical SEO agent: crawl own public site, run checks, persist evidence (spec §5.3, §5.4). */
export async function runTechnicalAudit(ctx: RunContext, snapshot?: SiteSnapshot) {
  if (!ctx.runId) throw new Error('technical audit needs a run id');
  const snap = snapshot ?? (await crawlSite(ctx.config, ctx.fetch, ctx.now));
  const { issues, perPage, stats } = runChecks(snap, ctx.config);
  await ctx.db.tx(async (q) => {
    for (const p of snap.pages) {
      await q.query(
        `insert into page_audits (run_id, project_id, url, page_type, status, data, issues) values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)
         on conflict (run_id, url) do nothing`,
        [ctx.runId, ctx.projectId, p.url, p.pageType, p.status, j({
          finalUrl: p.finalUrl, ms: p.ms, locale: p.locale, lang: p.lang, dir: p.dir, title: p.title, description: p.description, robots: p.robots,
          xRobots: p.xRobots, canonical: p.canonical, hreflang: p.hreflang, h1: p.h1, jsonLdTypes: p.jsonLd.types, words: p.words,
          images: p.images, imagesWithoutAlt: p.imagesWithoutAlt, cta: p.ctaMatches, disclosure: p.disclosureFound, internalLinks: p.internalLinks.length,
        }), j(perPage.get(p.url) ?? [])]);
    }
    for (const i of issues) {
      await q.query('insert into site_issues (project_id, run_id, code, severity, message, urls) values ($1,$2,$3,$4,$5,$6::jsonb) on conflict do nothing',
        [ctx.projectId, ctx.runId, i.code, i.severity, i.message, j(i.urls.slice(0, 200))]);
    }
    // public catalog index (what the site shows; NOT verified inventory)
    for (const p of snap.pages.filter((x) => x.pageType === 'product' && x.status === 200)) {
      const product = p.jsonLd.raw.find((x) => (x as { '@type'?: string })?.['@type'] === 'Product') as { mpn?: string; name?: string; offers?: unknown } | undefined;
      const reference = product?.mpn ?? /Ref\.?\s*([A-Z0-9][A-Z0-9 \-]{2,40}?)\s*(?:·|\||$)/.exec(p.title ?? '')?.[1]?.trim() ?? null;
      const collection = (p.h1[0] ?? product?.name ?? '').replace(/^(Franck Muller|فرانك مولر)\s*/i, '').split(/[—-]/)[0].trim() || null;
      await q.query(
        `insert into catalog_public (project_id, url, locale, reference, collection, title, has_offer, last_seen) values ($1,$2,$3,$4,$5,$6,$7,$8)
         on conflict (project_id, url) do update set reference = excluded.reference, collection = excluded.collection, title = excluded.title,
           has_offer = excluded.has_offer, last_seen = excluded.last_seen`,
        [ctx.projectId, p.finalUrl, p.locale, reference, collection, p.title, Boolean(product?.offers), ctx.now]);
    }
  });
  return { stats, issues, snapshot: snap };
}

export const siteCrawlerConnector: Connector = {
  meta: {
    id: 'site_crawler', kind: 'crawl', description: "Crawl of the project's own public site: status, indexability, canonicals, hreflang, structured data, CTAs",
    auth: { type: 'none', env: [] }, rate_limit: 'bounded concurrency (config), max pages per run', licensing: 'own site', cost_estimate: 'free (CI minutes)', freshness: 'at run time', cadence: 'daily',
  },
  blocker: (ctx) => (ctx.config.connectors.site_crawler.enabled ? null : 'disabled in config'),
  async collect(ctx) {
    const r = await runTechnicalAudit(ctx);
    return { latestDataDate: ctx.now.toISOString().slice(0, 10), message: `${r.stats.pages_crawled} pages, ${r.stats.blockers} blockers, ${r.stats.errors} errors` };
  },
};
