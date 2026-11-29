import { describe, it, expect } from 'vitest';
import { classifyIntent, normalizeKeyword, scoreOpportunity, validatePublicCopy, scanConfidential, loadProjectConfig, countryFromGsc } from '@seo/shared';
import { robotsAllows, parseSitemap } from '@seo/shared/crawler/parse';
import { requiresApproval } from '../orchestrator/policy';
import { ROOT } from './helpers';

const lex = loadProjectConfig('01-watches', ROOT).lexicon;

describe('intent classification (EN/AR)', () => {
  it.each([
    ['Franck Muller price Dubai', 'commercial', 'AE'],
    ['buy franck muller vanguard', 'transactional', null],
    ['سعر ساعة فرانك مولر في دبي', 'commercial', 'AE'],
    ['how to tell a fake franck muller', 'informational', null],
    ['franck muller casablanca', 'navigational', null],
    ['شراء ساعة فرانك مولر الرياض', 'transactional', 'SA'],
  ])('%s -> %s', (kw, intent, region) => {
    const c = classifyIntent(kw, lex);
    expect(c.intent).toBe(intent);
    if (region) expect(c.facets.regions).toContain(region);
  });
  it('normalizes Arabic variants', () => {
    expect(normalizeKeyword('أسعار ساعات')).toBe(normalizeKeyword('اسعار ساعات'));
  });
});

describe('scoring never fabricates numbers', () => {
  it('returns null with missing inputs', () => {
    expect(scoreOpportunity({ commercialIntent: 'high', demand: null, supplyFit: 'unknown', confidence: 'low', effort: 'low' }))
      .toEqual({ score: null, missing: ['measured_demand', 'verified_supply'] });
  });
  it('scores when all inputs are known', () => {
    const s = scoreOpportunity({ commercialIntent: 'high', demand: 'medium', supplyFit: 'verified', confidence: 'medium', effort: 'low' });
    expect(s.score).toBeGreaterThan(0);
    expect(s.missing).toEqual([]);
  });
});

describe('public-copy validation and confidentiality', () => {
  it('blocks unsupported claims', () => {
    expect(validatePublicCopy('Authorized dealer with full warranty, 28% of retail').passed).toBe(false);
    expect(validatePublicCopy('وكيل معتمد مع ضمان').passed).toBe(false);
    expect(validatePublicCopy('Only 2 left! Price AED 45,000').issues.length).toBeGreaterThan(0);
    expect(validatePublicCopy('Reference V 45 SC DT, specifications confirmed for the individual piece before sale.').passed).toBe(true);
  });
  it('detects secrets and supplier-cost fields', () => {
    expect(scanConfidential('supplier_price: 1234')).not.toHaveLength(0);
    expect(scanConfidential('postgres://user:pw@host/db')).not.toHaveLength(0);
    expect(scanConfidential('Franck Muller Vanguard')).toHaveLength(0);
  });
});

describe('crawler helpers', () => {
  it('robots.txt evaluation', () => {
    expect(robotsAllows('User-agent: *\nDisallow: /', '/x')).toBe(false);
    expect(robotsAllows('User-agent: *\nDisallow: /admin\nAllow: /admin/public', '/admin/public/a')).toBe(true);
    expect(robotsAllows('User-agent: *\nDisallow: /admin', '/watches')).toBe(true);
    expect(robotsAllows('', '/x')).toBe(true);
  });
  it('sitemap parsing with alternates', () => {
    const s = parseSitemap('<urlset><url><loc>https://a.test/en</loc><xhtml:link rel="alternate" hreflang="ar" href="https://a.test/ar" /><lastmod>2026-11-28</lastmod></url></urlset>');
    expect(s).toEqual([{ loc: 'https://a.test/en', lastmod: '2026-11-28', alternates: [{ lang: 'ar', href: 'https://a.test/ar' }] }]);
  });
  it('GSC country codes map to configured markets', () => {
    expect(['are', 'sau', 'qat', 'kwt', 'omn', 'bhr'].map(countryFromGsc)).toEqual(['AE', 'SA', 'QA', 'KW', 'OM', 'BH']);
  });
});

describe('approval policy', () => {
  it('site-changing and spending operations require approval', () => {
    for (const op of ['indexing_directive', 'domain_migration', 'arabic_commercial_copy', 'paid_tool', 'ai_budget_change'] as const) expect(requiresApproval(op)).toBe(true);
    expect(requiresApproval('read_only_audit')).toBe(false);
  });
});

describe('repository scan', () => {
  it('flags values, not policy prose', async () => {
    const { scanRepositoryText } = await import('@seo/shared');
    expect(scanRepositoryText('Never expose supplier costs.')).toHaveLength(0);
    expect(scanRepositoryText('supplier_price: 12500')).not.toHaveLength(0);
    expect(scanRepositoryText('key sk-ant-api03-abcdefghijklmnop')).not.toHaveLength(0);
  });
});

describe('database concurrency limiter', () => {
  it('never runs more than `size` tasks at once and preserves results', async () => {
    const { Semaphore } = await import('@seo/shared');
    const s = new Semaphore(3);
    let active = 0, peak = 0;
    const out = await Promise.all(Array.from({ length: 10 }, (_, i) => s.use(async () => {
      active++; peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return i;
    })));
    expect(peak).toBe(3);
    expect(out).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});
