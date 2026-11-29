import type { RunContext } from '../context';
import { createAction } from '../repo';

/**
 * Content & Programmatic SEO + Authority & Trust agents: turn audit findings into task-contract
 * backlog items. Nothing here edits the website; changes go through reviewed pull requests.
 */
interface Rule {
  agent: string; title: string; action: string; risk: 'low' | 'medium' | 'high'; approval: boolean;
  hypothesis: string; expected: string; validation: string; rollback: string;
}
const RULES: Record<string, Rule> = {
  robots_disallow_all: {
    agent: 'technical', title: 'Owner decision: when and on which domain to open indexing', risk: 'high', approval: true,
    action: 'Decide the final brand/domain first, then launch indexable on that domain (robots allow, remove noindex, production sitemap). Avoid indexing the temporary vercel.app host to prevent a later migration.',
    hypothesis: 'No organic acquisition is possible while robots.txt disallows all crawling.', expected: 'Pages become eligible for crawling and indexing.',
    validation: 'robots.txt/noindex checks pass on the chosen domain; GSC property verified; sitemap submitted.', rollback: 'Restore preview robots/noindex via environment flag.',
  },
  noindex: {
    agent: 'technical', title: 'Remove preview noindex at launch (owner-approved)', risk: 'high', approval: true,
    action: 'Ship production mode (GWV_ENV=production) only on the approved domain once catalog evidence is verified.',
    hypothesis: 'noindex prevents every page from appearing in search.', expected: 'Index-eligible pages > 0.', validation: 'Crawler shows eligible_pages > 0; URL Inspection sample indexed.', rollback: 'Re-enable preview mode.',
  },
  breadcrumb_missing: {
    agent: 'content', title: 'Add BreadcrumbList structured data to product pages', risk: 'low', approval: true,
    action: 'Emit BreadcrumbList JSON-LD (Home > Collection > Product) matching the visible breadcrumb, in both locales.',
    hypothesis: 'Breadcrumb markup clarifies site hierarchy for search engines.', expected: 'Valid BreadcrumbList on all product pages.',
    validation: 'Rich Results test on samples; crawler check passes.', rollback: 'Revert PR.',
  },
  jsonld_language_mismatch: {
    agent: 'content', title: 'Localize Product structured data on Arabic pages', risk: 'low', approval: true,
    action: 'Use the Arabic title/description (title_ar/description_ar) in Product JSON-LD on /ar URLs so markup matches visible content.',
    hypothesis: 'Structured data must match visible content; English markup on Arabic pages is inconsistent.', expected: 'Arabic pages carry Arabic Product markup.',
    validation: 'Crawler check passes; Arabic copy reviewed by a native speaker (approval required for Arabic commercial copy).', rollback: 'Revert PR.',
  },
  sitemap_alternates_not_listed: {
    agent: 'technical', title: 'List every language URL as its own <loc> in the sitemap', risk: 'low', approval: true,
    action: 'Add /ar URLs as separate <url> entries, each with the full reciprocal xhtml:link set (en, ar, x-default).',
    hypothesis: 'Each language version should be discoverable directly via the sitemap.', expected: 'Sitemap URL count doubles; hreflang sets complete.',
    validation: 'Sitemap validator + crawler reciprocity check.', rollback: 'Revert PR.',
  },
  hreflang_no_xdefault: {
    agent: 'technical', title: 'Add x-default hreflang on all localized pages', risk: 'low', approval: true,
    action: 'Include x-default (pointing to the English URL or a language selector) in every page alternates set, not only the home page.',
    hypothesis: 'Consistent hreflang sets reduce wrong-language serving.', expected: 'All pages have en, ar and x-default.', validation: 'Crawler check passes.', rollback: 'Revert PR.',
  },
  related_products_missing: {
    agent: 'content', title: 'Add a related-products block on product pages', risk: 'medium', approval: true,
    action: 'Link 3-6 related verified products (same collection first) from each product page, in the same locale.',
    hypothesis: 'Internal links help discovery of the catalog and give buyers alternatives.', expected: 'Every product page links to >= 2 related products.',
    validation: 'Crawler check; no links to unpublished/unverified items.', rollback: 'Revert PR.',
  },
  cta_missing: {
    agent: 'conversion', title: 'Ensure a WhatsApp CTA is present on every product page (both locales)', risk: 'medium', approval: true,
    action: 'Render the WhatsApp inquiry CTA on Arabic and English product pages, with a privacy-safe whatsapp_click analytics event (no phone numbers or message text).',
    hypothesis: 'Primary conversion is a qualified WhatsApp inquiry; pages without a CTA cannot convert.', expected: 'CTA detected on 100% of product pages.',
    validation: 'Crawler CTA check; GA4 DebugView shows event without PII.', rollback: 'Revert PR.',
  },
  disclosure_missing: {
    agent: 'authority', title: 'Show the independent-dealer disclosure on every product page', risk: 'low', approval: true,
    action: 'Render the configured independent-reseller disclosure text in the visible product page body for each locale.',
    hypothesis: 'Clear disclosure is required for trust and accurate representation.', expected: 'Disclosure detected on 100% of product pages.', validation: 'Crawler check.', rollback: 'Revert PR.',
  },
  faceted_collections_canonicalized: {
    agent: 'content', title: 'Create indexable collection hub pages (EN/AR) instead of query-string filters', risk: 'medium', approval: true,
    action: 'Give each collection with verified products a stable URL (e.g. /en/watches/collection/vanguard and /ar/...) with unique title/H1, a short factual intro, the product grid and reciprocal hreflang; keep ?filters canonicalized.',
    hypothesis: 'Collection queries (e.g. "Franck Muller Vanguard UAE") need a matching landing page; filter URLs canonicalize to /watches and cannot rank for them.',
    expected: 'One indexable hub per collection with verified supply; measured impressions for collection queries after launch.',
    validation: 'Only collections with verified products; claim validator; native Arabic review; crawler checks.', rollback: 'Revert PR (redirect hubs to /watches).',
  },
  canonical_missing: {
    agent: 'technical', title: 'Add self-referencing canonicals', risk: 'low', approval: true, action: 'Emit an absolute self canonical on all public pages.',
    hypothesis: 'Canonicals consolidate signals.', expected: '0 pages without canonical.', validation: 'Crawler check.', rollback: 'Revert PR.',
  },
  hreflang_not_reciprocal: {
    agent: 'technical', title: 'Fix non-reciprocal hreflang', risk: 'low', approval: true, action: 'Make every alternate link back to its counterpart.',
    hypothesis: 'Non-reciprocal hreflang is ignored.', expected: '0 reciprocity errors.', validation: 'Crawler check.', rollback: 'Revert PR.',
  },
};

export async function backlogFromAudit(ctx: RunContext) {
  if (!ctx.runId) return { created: 0 };
  const issues = await ctx.db.query<{ code: string; severity: string; message: string; urls: string[] }>(
    'select code, severity, message, urls from site_issues where run_id = $1 and project_id = $2', [ctx.runId, ctx.projectId]);
  let created = 0;
  for (const i of issues) {
    const r = RULES[i.code];
    if (!r) continue;
    const id = await createAction(ctx.db, {
      project_id: ctx.projectId, agent: r.agent, title: r.title, evidence: [{ type: 'site_issue', code: i.code, severity: i.severity, message: i.message, sample_urls: i.urls.slice(0, 5), run_id: ctx.runId }],
      hypothesis: r.hypothesis, action: r.action, expected_outcome: r.expected, risk: r.risk, approval_required: r.approval, status: 'proposed',
      validation: r.validation, rollback: r.rollback, fingerprint: `issue:${i.code}`,
    });
    if (id) created++;
  }
  // Authority & trust gaps (weekly-ish, idempotent by fingerprint)
  const [home] = await ctx.db.query<{ data: { jsonLdTypes: string[] } }>(
    "select data from page_audits where run_id = $1 and page_type = 'home' and status = 200 limit 1", [ctx.runId]);
  if (home && !home.data.jsonLdTypes.some((t) => t === 'Organization' || t === 'OnlineStore' || t === 'Store')) {
    if (await createAction(ctx.db, {
      project_id: ctx.projectId, agent: 'authority', title: 'Add Organization structured data (name, url, logo, contact) after brand decision', risk: 'low', approval_required: true,
      evidence: [{ type: 'page_audit', page: 'home', jsonLdTypes: home.data.jsonLdTypes }], hypothesis: 'Entity markup helps search engines understand the business.',
      action: 'Emit Organization JSON-LD on the home page with the final brand name and domain (wait for the owner naming decision).', expected_outcome: 'Valid Organization markup.',
      validation: 'Rich Results test.', rollback: 'Revert PR.', fingerprint: 'trust:organization_schema',
    })) created++;
  }
  const types = new Set((await ctx.db.query<{ page_type: string }>('select distinct page_type from page_audits where run_id = $1', [ctx.runId])).map((r) => r.page_type));
  if (!types.has('guide') || types.size < 6) {
    if (await createAction(ctx.db, {
      project_id: ctx.projectId, agent: 'authority', title: 'Plan useful buyer guides: authenticity checks, GCC delivery & duties, price guide', risk: 'medium', approval_required: true,
      evidence: [{ type: 'content_inventory', page_types: [...types] }], hypothesis: 'Buyers search authenticity, delivery and price questions before purchase; the site has no dedicated guides.',
      action: 'Research questions (GSC, WhatsApp FAQs) then draft EN/AR guides grounded in verified facts only; no country pages unless genuinely different (duties, delivery, currency).',
      expected_outcome: 'Guides that answer real pre-purchase questions and earn links.', validation: 'Factual review; claim validator; native Arabic review.', rollback: 'Unpublish via PR.',
      fingerprint: 'trust:buyer_guides',
    })) created++;
  }
  return { created };
}
