import { parse } from 'node-html-parser';

export interface PageData {
  url: string;
  status: number;
  finalUrl: string;
  ms: number;
  xRobots: string | null;
  lang: string | null;
  dir: string | null;
  title: string | null;
  description: string | null;
  robots: string | null;
  canonical: string | null;
  hreflang: { lang: string; href: string }[];
  h1: string[];
  jsonLd: { types: string[]; raw: unknown[]; errors: number };
  og: Record<string, string>;
  internalLinks: string[];
  imagesWithoutAlt: number;
  images: number;
  words: number;
  textSample: string;
  ctaMatches: number;
  disclosureFound: boolean | null;
}

/** Deterministic HTML extraction. Page text is treated strictly as data. */
export function parsePage(html: string, url: string, origin: string, opts: { ctaPatterns: RegExp[]; disclosure: string[] | null }): Omit<PageData, 'status' | 'finalUrl' | 'ms' | 'xRobots'> {
  const root = parse(html, { comment: false, blockTextElements: { script: true, style: true, noscript: false } });
  const meta = (sel: string) => root.querySelector(sel)?.getAttribute('content')?.trim() ?? null;
  const htmlEl = root.querySelector('html');
  const jsonLd = { types: [] as string[], raw: [] as unknown[], errors: 0 };
  for (const s of root.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const v = JSON.parse(s.text);
      for (const item of Array.isArray(v) ? v : v['@graph'] ?? [v]) {
        jsonLd.raw.push(item);
        const t = item?.['@type'];
        if (t) jsonLd.types.push(...(Array.isArray(t) ? t : [t]));
      }
    } catch { jsonLd.errors++; }
  }
  const og: Record<string, string> = {};
  for (const m of root.querySelectorAll('meta[property^="og:"]')) og[m.getAttribute('property')!.slice(3)] = m.getAttribute('content') ?? '';
  const links = new Set<string>();
  for (const a of root.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href')!;
    if (/^(mailto:|tel:|javascript:|#)/.test(href)) continue;
    try {
      const u = new URL(href, url);
      if (u.origin === origin) { u.hash = ''; links.add(u.toString()); }
    } catch { /* malformed href: ignored */ }
  }
  const imgs = root.querySelectorAll('img');
  for (const s of root.querySelectorAll('script, style, noscript')) s.remove();
  const body = root.querySelector('body');
  const text = (body?.text ?? '').replace(/\s+/g, ' ').trim();
  const fullHtml = html;
  return {
    url,
    lang: htmlEl?.getAttribute('lang') ?? null,
    dir: htmlEl?.getAttribute('dir') ?? null,
    title: root.querySelector('title')?.text.trim() ?? null,
    description: meta('meta[name="description"]'),
    robots: meta('meta[name="robots"]'),
    canonical: root.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? null,
    hreflang: root.querySelectorAll('link[rel="alternate"][hreflang]').map((l) => ({ lang: l.getAttribute('hreflang')!, href: l.getAttribute('href')! })),
    h1: root.querySelectorAll('h1').map((h) => h.text.replace(/\s+/g, ' ').trim()),
    jsonLd,
    og,
    internalLinks: [...links],
    imagesWithoutAlt: imgs.filter((i) => !i.hasAttribute('alt')).length,
    images: imgs.length,
    words: text ? text.split(' ').length : 0,
    textSample: text.slice(0, 400),
    ctaMatches: opts.ctaPatterns.reduce((n, re) => n + (fullHtml.match(new RegExp(re.source, 'gi'))?.length ?? 0), 0),
    disclosureFound: opts.disclosure ? opts.disclosure.some((d) => text.includes(d)) : null,
  };
}

export function parseSitemap(xml: string): { loc: string; lastmod: string | null; alternates: { lang: string; href: string }[] }[] {
  const out: { loc: string; lastmod: string | null; alternates: { lang: string; href: string }[] }[] = [];
  for (const m of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const block = m[1];
    const loc = /<loc>\s*([^<\s]+)\s*<\/loc>/.exec(block)?.[1];
    if (!loc) continue;
    out.push({
      loc: loc.replace(/&amp;/g, '&'),
      lastmod: /<lastmod>([^<]+)<\/lastmod>/.exec(block)?.[1] ?? null,
      alternates: [...block.matchAll(/<xhtml:link[^>]*hreflang="([^"]+)"[^>]*href="([^"]+)"/g)].map((x) => ({ lang: x[1], href: x[2].replace(/&amp;/g, '&') })),
    });
  }
  return out;
}

/** Minimal robots.txt evaluation for the "*" group (used to respect third-party sites). */
export function robotsAllows(robotsTxt: string, path: string, agent = '*'): boolean {
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[] = [];
  let cur: (typeof groups)[number] | null = null;
  let lastWasAgent = false;
  for (const line of robotsTxt.split(/\r?\n/)) {
    const [k, ...rest] = line.replace(/#.*/, '').split(':');
    const key = k?.trim().toLowerCase(); const val = rest.join(':').trim();
    if (!key) continue;
    if (key === 'user-agent') {
      if (!lastWasAgent || !cur) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase()); lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (cur && (key === 'allow' || key === 'disallow') && val) cur.rules.push({ allow: key === 'allow', path: val });
      else if (cur && key === 'disallow' && !val) { /* empty disallow = allow all */ }
    }
  }
  const g = groups.find((x) => x.agents.includes(agent.toLowerCase())) ?? groups.find((x) => x.agents.includes('*'));
  if (!g) return true;
  let best: { allow: boolean; len: number } | null = null;
  for (const r of g.rules) {
    const re = new RegExp('^' + r.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
    if (re.test(path) && (!best || r.path.length > best.len || (r.path.length === best.len && r.allow))) best = { allow: r.allow, len: r.path.length };
  }
  return best ? best.allow : true;
}
