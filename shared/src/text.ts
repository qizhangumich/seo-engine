import type { ProjectConfig } from './config';

/** Lowercase, strip Arabic diacritics/tatweel, unify alef/ya/ta-marbuta variants, collapse spaces. */
export function normalizeKeyword(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[إأآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/[^\p{L}\p{N}\s.-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function detectLanguage(s: string): 'ar' | 'en' {
  return /[\u0600-\u06FF]/.test(s) ? 'ar' : 'en';
}

export type Intent = 'transactional' | 'commercial' | 'informational' | 'navigational' | 'unknown';

const has = (text: string, terms: string[]) => terms.some((t) => text.includes(normalizeKeyword(t)));

/**
 * Rule-based intent classification (deterministic, explainable). Returns facets so the dashboard can
 * show *why* a keyword was classified, and so commercial value is never guessed by a model.
 */
export function classifyIntent(keyword: string, lex: ProjectConfig['lexicon']) {
  const k = ` ${normalizeKeyword(keyword)} `;
  const facets = {
    brand: has(k, lex.brand_terms),
    collection: lex.collections.find((c) => k.includes(` ${normalizeKeyword(c)} `) || k.includes(normalizeKeyword(c))) ?? null,
    reference: /\b\d{3,5}\s?[a-z]{1,4}\b/i.test(k),
    price: has(k, lex.price),
    purchase: has(k, lex.purchase),
    authenticity: has(k, lex.authenticity),
    informational: has(k, lex.informational),
    regions: Object.entries(lex.regions).filter(([, terms]) => has(k, terms)).map(([cc]) => cc),
  };
  let intent: Intent = 'unknown';
  if (facets.purchase) intent = 'transactional';
  else if (facets.price || ((facets.reference || facets.collection) && facets.regions.length)) intent = 'commercial';
  else if (facets.authenticity || facets.informational) intent = 'informational';
  else if (facets.brand || facets.collection || facets.reference) intent = 'navigational';
  const cluster = [facets.brand ? 'brand' : null, facets.collection, facets.reference ? 'reference' : null,
    facets.price ? 'price' : facets.purchase ? 'purchase' : facets.authenticity ? 'authenticity' : null]
    .filter(Boolean).join(':') || null;
  return { intent, facets, cluster };
}

export const isHighIntent = (i: string | null | undefined) => i === 'transactional' || i === 'commercial';

/** GSC returns ISO-3166 alpha-3 lowercase; the engine stores alpha-2 for configured markets. */
const A3: Record<string, string> = { are: 'AE', sau: 'SA', qat: 'QA', kwt: 'KW', omn: 'OM', bhr: 'BH', hkg: 'HK', gbr: 'GB', usa: 'US', ind: 'IN', chn: 'CN' };
export const countryFromGsc = (c: string) => A3[c.toLowerCase()] ?? c.toUpperCase();
const NAMES: Record<string, string> = {
  'united arab emirates': 'AE', 'saudi arabia': 'SA', qatar: 'QA', kuwait: 'KW', oman: 'OM', bahrain: 'BH',
  'hong kong': 'HK', 'united kingdom': 'GB', 'united states': 'US', india: 'IN', china: 'CN',
};
export const countryFromName = (n: string) => NAMES[n.toLowerCase()] ?? (n === '(not set)' ? 'ZZ' : n);
