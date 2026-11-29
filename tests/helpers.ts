import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, loadProjectConfig, repoRoot, type Db, type RunContext, type ProjectConfig } from '@seo/shared';
import { migrate } from '@seo/shared/db/migrate';
import { syncAll } from '../orchestrator/scheduler';

export const ROOT = repoRoot();
export const NOW = new Date('2026-11-29T03:00:00Z');

export async function freshDb(dir?: string): Promise<Db> {
  const db = await openDb(dir ? `pglite:${dir}` : 'pglite:memory');
  await migrate(db);
  await syncAll(db, ROOT);
  return db;
}
export const tempDir = () => mkdtempSync(path.join(tmpdir(), 'seo-engine-'));

/** A second, test-only enabled project to prove isolation (inserted directly; not a real project). */
export async function addTestProject(db: Db, id = '99-test') {
  const cfg = { ...loadProjectConfig('01-watches', ROOT), project_id: id, name: 'Isolation test project' };
  await db.query("insert into projects (id, name, status, config) values ($1, $2, 'pilot', $3::jsonb) on conflict do nothing", [id, cfg.name, JSON.stringify(cfg)]);
  return id;
}

export function ctxFor(db: Db, overrides: Partial<RunContext> & { config?: ProjectConfig } = {}): RunContext {
  return {
    db, projectId: '01-watches', config: loadProjectConfig('01-watches', ROOT), root: ROOT, now: NOW, runId: null,
    env: { SEO_ENABLE_SYNTHETIC: 'true' }, fetch: fixtureFetch, log: () => {}, ...overrides,
  };
}

// ---------------------------------------------------------------- SYNTHETIC fixture website (labelled; offline)
const ORIGIN = 'https://gulf-watch-vault.vercel.app';
const page = (lang: 'en' | 'ar', p: string, body: string, extra = '') => `<!doctype html><html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><head>
<title>${lang === 'ar' ? 'صفحة' : 'Page'} ${p} · Fixture</title><meta name="description" content="Fixture ${p} ${lang}"><meta name="robots" content="noindex, nofollow">
<link rel="canonical" href="${ORIGIN}/${lang}${p}"><link rel="alternate" hreflang="en" href="${ORIGIN}/en${p}"><link rel="alternate" hreflang="ar" href="${ORIGIN}/ar${p}">${extra}</head>
<body><h1>${p || 'Home'}</h1>${body}<p>${lang === 'ar' ? 'بائع مستقل. لسنا وكيلاً معتمداً' : 'Independent reseller. Not an authorised dealer'}</p>
<a href="/${lang}">home</a><a href="/${lang}/watches">watches</a><a href="/${lang}/watches/vanguard-v45">v45</a></body></html>`;
const product = (lang: 'en' | 'ar') => page(lang, '/watches/vanguard-v45', `<a href="https://wa.me/000">WhatsApp</a>`,
  `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Product', name: 'Franck Muller Vanguard', mpn: 'V 45 SC DT', description: 'English text' })}</script>`);
const SITE: Record<string, string> = {
  '/robots.txt': 'User-Agent: *\nDisallow: /\n',
  '/sitemap.xml': `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
<url><loc>${ORIGIN}/en</loc><xhtml:link rel="alternate" hreflang="ar" href="${ORIGIN}/ar" /></url>
<url><loc>${ORIGIN}/en/watches/vanguard-v45</loc><xhtml:link rel="alternate" hreflang="ar" href="${ORIGIN}/ar/watches/vanguard-v45" /></url></urlset>`,
  '/en': page('en', '', ''), '/ar': page('ar', '', ''), '/en/watches': page('en', '/watches', ''), '/ar/watches': page('ar', '/watches', ''),
  '/en/watches/vanguard-v45': product('en'), '/ar/watches/vanguard-v45': product('ar'),
};
export const fixtureFetch: typeof fetch = async (input) => {
  const u = new URL(String(input instanceof Request ? input.url : input));
  if (u.origin !== ORIGIN) return new Response('not found', { status: 404 });
  const p = u.pathname === '/' ? '/en' : u.pathname;
  const body = SITE[p];
  const res = new Response(body ?? 'not found', { status: body ? 200 : 404, headers: { 'content-type': p.endsWith('.xml') ? 'application/xml' : 'text/html' } });
  Object.defineProperty(res, 'url', { value: `${ORIGIN}${p}` });
  return res;
};

export const syntheticEvent = (overrides: Record<string, unknown> = {}) => ({
  connector: 'synthetic_test', source_name: 'SYNTHETIC fixture', source_url: 'https://example.com/synthetic-event', observed_at: NOW.toISOString(),
  event_start: '2026-12-10', event_end: '2026-12-13', geography: ['AE'], topic: 'motorsport', title: 'SYNTHETIC: Test motorsport weekend in Abu Dhabi',
  evidence: { city: 'Abu Dhabi', city_ar: 'أبوظبي', event_short: 'race weekend', event_short_ar: 'سباق' }, confidence: 'medium' as const, synthetic: true, ...overrides,
});
