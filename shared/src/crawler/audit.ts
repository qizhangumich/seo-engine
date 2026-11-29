import type { ProjectConfig } from '../config';
import { parsePage, parseSitemap, type PageData } from './parse';
import { pool, USER_AGENT } from '../http';

export type Severity = 'blocker' | 'error' | 'warning' | 'info';
export interface Issue { code: string; severity: Severity; message: string; urls: string[] }
export interface SiteSnapshot {
  origin: string;
  fetchedAt: string;
  robotsTxt: string | null;
  robotsStatus: number | null;
  sitemap: ReturnType<typeof parseSitemap>;
  sitemapStatus: number | null;
  pages: (PageData & { pageType: string; locale: string | null })[];
}

const MAX_PARAM_URLS = 15;

export function pageTypeOf(pathname: string, cfg: ProjectConfig): string {
  for (const [name, re] of Object.entries(cfg.page_types)) if (new RegExp(re).test(pathname)) return name;
  return 'other';
}
const localeOf = (pathname: string, cfg: ProjectConfig) => cfg.languages.find((l) => pathname === `/${l}` || pathname.startsWith(`/${l}/`)) ?? null;

/** Crawl the project's own public site: sitemap URLs + their alternates + internal links (bounded). */
export async function crawlSite(cfg: ProjectConfig, fetchImpl: typeof fetch, now = new Date()): Promise<SiteSnapshot> {
  const origin = new URL(cfg.site_url).origin;
  const get = async (url: string) => {
    const t0 = Date.now();
    try {
      const res = await fetchImpl(url, { redirect: 'follow', headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xml;q=0.9,*/*;q=0.5' }, signal: AbortSignal.timeout(30_000) });
      return { status: res.status, finalUrl: res.url || url, text: await res.text(), ms: Date.now() - t0, xRobots: res.headers.get('x-robots-tag') };
    } catch {
      return { status: 0, finalUrl: url, text: '', ms: Date.now() - t0, xRobots: null };
    }
  };
  const robots = await get(`${origin}/robots.txt`);
  const sm = await get(`${origin}/sitemap.xml`);
  const sitemap = sm.status === 200 ? parseSitemap(sm.text) : [];
  const queue: string[] = [];
  const seen = new Set<string>();
  let parameterized = 0;
  const push = (u: string) => {
    try {
      const x = new URL(u, origin);
      x.hash = '';
      if (x.origin !== origin || seen.has(x.toString())) return;
      if (x.search && ++parameterized > MAX_PARAM_URLS) return; // facet/filter URLs: sample only
      seen.add(x.toString()); queue.push(x.toString());
    } catch { /* ignore malformed */ }
  };
  push(cfg.site_url);
  for (const s of sitemap) { push(s.loc); s.alternates.forEach((a) => push(a.href)); }
  const ctaPatterns = cfg.cta_patterns.map((p) => new RegExp(p, 'i'));
  const pages: SiteSnapshot['pages'] = [];
  while (queue.length && pages.length < cfg.connectors.site_crawler.max_pages) {
    const batch = queue.splice(0, Math.min(queue.length, cfg.connectors.site_crawler.max_pages - pages.length));
    const results = await pool(batch, cfg.connectors.site_crawler.concurrency, async (url) => {
      const r = await get(url);
      const pathname = new URL(r.finalUrl).pathname;
      const locale = localeOf(pathname, cfg);
      const parsed = r.status === 200 && r.text.includes('<html')
        ? parsePage(r.text, r.finalUrl, origin, { ctaPatterns, disclosure: locale ? cfg.required_disclosures[locale] ?? null : null })
        : null;
      return { url, r, parsed, pageType: pageTypeOf(pathname, cfg), locale };
    });
    for (const { url, r, parsed, pageType, locale } of results) {
      if (r.status === 200 && pages.some((p) => p.finalUrl === r.finalUrl)) continue; // redirect to an already-crawled URL
      pages.push({
        ...(parsed ?? emptyPage(url)), url, status: r.status, finalUrl: r.finalUrl, ms: r.ms, xRobots: r.xRobots, pageType, locale,
      });
      parsed?.internalLinks.forEach(push);
    }
  }
  return { origin, fetchedAt: now.toISOString(), robotsTxt: robots.status === 200 ? robots.text : null, robotsStatus: robots.status, sitemap, sitemapStatus: sm.status, pages };
}

function emptyPage(url: string): Omit<PageData, 'status' | 'finalUrl' | 'ms' | 'xRobots'> {
  return { url, lang: null, dir: null, title: null, description: null, robots: null, canonical: null, hreflang: [], h1: [], jsonLd: { types: [], raw: [], errors: 0 },
    og: {}, internalLinks: [], imagesWithoutAlt: 0, images: 0, words: 0, textSample: '', ctaMatches: 0, disclosureFound: null };
}

const noindex = (p: { robots: string | null; xRobots: string | null }) => /noindex/i.test(`${p.robots ?? ''} ${p.xRobots ?? ''}`);
const abs = (href: string, base: string) => { try { return new URL(href, base).toString(); } catch { return href; } };

/**
 * Technical SEO checks (spec §5.4). Pure function over a snapshot so it is unit-testable.
 * Severity respects the configured indexing intent: in preview mode "noindex" is reported once as
 * a blocker for organic acquisition, not as hundreds of page errors.
 */
export function runChecks(snap: SiteSnapshot, cfg: ProjectConfig): { issues: Issue[]; perPage: Map<string, string[]>; stats: Record<string, number> } {
  const issues = new Map<string, Issue>();
  const perPage = new Map<string, string[]>();
  const add = (code: string, severity: Severity, message: string, url?: string) => {
    const i = issues.get(code) ?? { code, severity, message, urls: [] };
    if (url && !i.urls.includes(url)) i.urls.push(url);
    issues.set(code, i);
    if (url) perPage.set(url, [...(perPage.get(url) ?? []), code]);
  };
  const expectIndex = cfg.indexing.expected_indexable;
  const ok = snap.pages.filter((p) => p.status === 200);
  const public200 = ok.filter((p) => p.pageType !== 'account');

  // robots.txt and sitemap
  if (snap.robotsStatus !== 200) add('robots_missing', 'error', 'robots.txt does not return 200');
  else if (/^\s*disallow:\s*\/\s*$/im.test(snap.robotsTxt ?? '') && !/allow:\s*\/\S/i.test(snap.robotsTxt ?? ''))
    add('robots_disallow_all', 'blocker', expectIndex ? 'robots.txt blocks all crawling but the site is expected to be indexable' : 'robots.txt blocks all crawling (preview mode). Organic acquisition cannot start until the owner opens indexing.');
  if (snap.sitemapStatus !== 200) add('sitemap_missing', 'error', 'sitemap.xml does not return 200');
  else if (!snap.sitemap.length) add('sitemap_empty', 'error', 'sitemap.xml has no <url> entries');

  // indexability
  const ni = public200.filter(noindex);
  if (ni.length) add('noindex', expectIndex ? 'error' : 'blocker', expectIndex ? 'Pages carry noindex' : `All ${ni.length}/${public200.length} public pages carry noindex (preview mode)`, undefined);
  ni.forEach((p) => perPage.set(p.url, [...(perPage.get(p.url) ?? []), 'noindex']));

  for (const p of snap.pages) {
    if (p.status === 0) add('fetch_failed', 'error', 'Page could not be fetched (network/timeout)', p.url);
    else if (p.status >= 400) add(`http_${p.status}`, 'error', `Internal URL returns HTTP ${p.status}`, p.url);
  }

  const isVariant = (p: { canonical: string | null; finalUrl: string }) => Boolean(p.canonical) && abs(p.canonical!, p.finalUrl) !== p.finalUrl;
  const canonicalPages = public200.filter((p) => !isVariant(p));
  const facets = public200.filter((p) => isVariant(p) && new URL(p.finalUrl).search && abs(p.canonical!, p.finalUrl) === new URL(p.finalUrl).origin + new URL(p.finalUrl).pathname);
  if (facets.length) add('faceted_collections_canonicalized', 'info', `${facets.length}+ filter URLs (e.g. ?collection=) canonicalize to their hub: collections have no indexable landing pages of their own`);
  const titles = new Map<string, string[]>(), descs = new Map<string, string[]>();
  for (const p of public200) {
    if (!p.title) add('title_missing', 'error', 'Missing <title>', p.url);
    else if (!isVariant(p)) {
      titles.set(p.title, [...(titles.get(p.title) ?? []), p.url]);
      if (p.title.length > 65) add('title_long', 'info', 'Title longer than ~65 characters may be truncated in results', p.url);
    }
    if (!p.description) add('description_missing', 'warning', 'Missing meta description', p.url);
    else if (!isVariant(p)) descs.set(p.description, [...(descs.get(p.description) ?? []), p.url]);
    if (!p.canonical) add('canonical_missing', 'error', 'Missing canonical link', p.url);
    else if (isVariant(p) && !facets.includes(p)) add('canonical_not_self', 'warning', 'Canonical points to a different URL (verify intended)', p.url);
    if (p.h1.length !== 1) add(p.h1.length ? 'h1_multiple' : 'h1_missing', 'warning', p.h1.length ? 'More than one <h1>' : 'No <h1>', p.url);
    if (p.locale && p.lang && !p.lang.toLowerCase().startsWith(p.locale)) add('lang_mismatch', 'error', '<html lang> does not match the URL locale', p.url);
    if (p.locale === 'ar' && p.dir !== 'rtl') add('ar_not_rtl', 'error', 'Arabic page without dir="rtl"', p.url);
    if (p.jsonLd.errors) add('jsonld_invalid', 'error', 'Unparseable JSON-LD block', p.url);
    if (p.jsonLd.raw.some((x) => x && typeof x === 'object' && ('aggregateRating' in (x as object) || 'review' in (x as object))))
      add('rating_markup', 'blocker', 'Rating/review markup present: must be backed by genuine visible reviews (spec: never fabricate ratings)', p.url);
    if (p.imagesWithoutAlt) add('img_alt_missing', 'warning', 'Images without alt attribute', p.url);
    if (p.ms > 2500) add('slow_response', 'warning', 'Server response slower than 2.5 s', p.url);
    if (p.hreflang.length && !p.hreflang.some((h) => h.lang === 'x-default')) add('hreflang_no_xdefault', 'info', 'hreflang set without x-default', p.url);
  }
  for (const [, urls] of titles) if (urls.length > 1) urls.forEach((u) => add('title_duplicate', 'warning', 'Duplicate title across pages', u));
  for (const [, urls] of descs) if (urls.length > 2) urls.forEach((u) => add('description_duplicate', 'info', 'Same meta description on 3+ pages', u));

  // hreflang reciprocity
  const byUrl = new Map(ok.map((p) => [p.finalUrl, p]));
  for (const p of canonicalPages) {
    for (const h of p.hreflang) {
      if (h.lang === 'x-default') continue;
      const target = byUrl.get(abs(h.href, p.finalUrl));
      if (!target) { add('hreflang_target_unverified', 'info', 'hreflang target not crawled or not 200', p.url); continue; }
      if (!target.hreflang.some((b) => abs(b.href, target.finalUrl) === p.finalUrl)) add('hreflang_not_reciprocal', 'error', 'hreflang alternate does not link back', p.url);
    }
  }

  // product pages (spec §5.2 minimum)
  const products = canonicalPages.filter((p) => p.pageType === 'product');
  for (const p of products) {
    if (!p.jsonLd.types.includes('Product')) add('product_schema_missing', 'warning', 'Product page without Product structured data', p.url);
    if (!p.jsonLd.types.includes('BreadcrumbList')) add('breadcrumb_missing', 'info', 'No BreadcrumbList structured data', p.url);
    if (p.ctaMatches === 0) add('cta_missing', 'warning', 'No WhatsApp call-to-action detected', p.url);
    if (p.disclosureFound === false) add('disclosure_missing', 'error', 'Independent-dealer disclosure text not found', p.url);
    const related = p.internalLinks.filter((l) => new RegExp(cfg.catalog.product_path).test(new URL(l).pathname) && l !== p.finalUrl && !l.includes(`/${p.locale === 'en' ? 'ar' : 'en'}/`));
    if (related.length < 2) add('related_products_missing', 'info', 'Fewer than two links to related products', p.url);
    if (p.locale === 'ar' && p.jsonLd.raw.some((x) => typeof (x as { description?: string })?.description === 'string' && !/[؀-ۿ]/.test((x as { description: string }).description)))
      add('jsonld_language_mismatch', 'info', 'Arabic page carries English Product name/description in structured data', p.url);
  }
  const sitemapLocs = new Set(snap.sitemap.map((s) => s.loc));
  const altOnly = snap.sitemap.flatMap((s) => s.alternates.map((a) => a.href)).filter((h) => !sitemapLocs.has(h));
  if (altOnly.length) add('sitemap_alternates_not_listed', 'info', `${new Set(altOnly).size} alternate-language URLs appear only as xhtml:link, not as their own <loc>`);
  for (const s of snap.sitemap) {
    const p = byUrl.get(s.loc);
    if (p && noindex(p) && expectIndex) add('sitemap_noindex', 'error', 'Sitemap lists a noindex URL', s.loc);
  }

  const eligible = public200.filter((p) => !noindex(p) && p.canonical && abs(p.canonical, p.finalUrl) === p.finalUrl && !/disallow:\s*\/\s*$/im.test(snap.robotsTxt ?? ''));
  const list = [...issues.values()];
  return {
    issues: list,
    perPage,
    stats: {
      pages_crawled: snap.pages.length,
      pages_200: ok.length,
      product_pages: products.length,
      eligible_pages: eligible.length,
      sitemap_urls: snap.sitemap.length,
      blockers: list.filter((i) => i.severity === 'blocker').length,
      errors: list.filter((i) => i.severity === 'error').length,
      warnings: list.filter((i) => i.severity === 'warning').length,
    },
  };
}
