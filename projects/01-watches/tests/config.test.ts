import { describe, it, expect } from 'vitest';
import { loadProjectConfig, repoRoot } from '@seo/shared';

describe('project 01 configuration', () => {
  const cfg = loadProjectConfig('01-watches', repoRoot());
  it('keeps safe defaults until the owner approves changes', () => {
    expect(cfg.paid_services_enabled).toBe(false);
    expect(cfg.monthly_incremental_api_budget_usd).toBe(0);
    expect(cfg.ai.enabled).toBe(false);
    expect(cfg.brand_name_is_final).toBe(false);
    expect(cfg.canonical_domain).toBeNull();
    expect(cfg.publication_mode).toBe('pull_request_review');
  });
  it('covers all GCC markets in EN and AR', () => {
    expect([...cfg.markets].sort()).toEqual(['AE', 'BH', 'KW', 'OM', 'QA', 'SA']);
    expect(cfg.languages).toEqual(['en', 'ar']);
    for (const m of cfg.markets) expect(cfg.lexicon.regions[m]?.length).toBeGreaterThan(0);
  });
});
