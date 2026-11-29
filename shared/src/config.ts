import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

/**
 * Project configuration contract. Everything business-specific (brand, domain, markets, KPIs,
 * lexicon, thresholds) lives in projects/<id>/config.yaml so the engine and dashboard stay generic.
 */
const Metric = z.object({
  id: z.string(),
  label: z.string(),
  formula: z.string(),
  source: z.string(),
  attribution_window: z.string().nullable().default(null),
  baseline: z.number().nullable().default(null),
  target: z.number().nullable().default(null), // owner-approved only
  freshness_days: z.number().default(7),
  responsible_agent: z.string(),
});
export type MetricDef = z.infer<typeof Metric>;

const Lexicon = z.object({
  brand_terms: z.array(z.string()).default([]),
  collections: z.array(z.string()).default([]),
  price: z.array(z.string()).default([]),
  purchase: z.array(z.string()).default([]),
  authenticity: z.array(z.string()).default([]),
  informational: z.array(z.string()).default([]),
  regions: z.record(z.string(), z.array(z.string())).default({}), // ISO alpha-2 -> terms (en + ar)
});

export const ProjectConfig = z.object({
  project_id: z.string().regex(/^\d{2}-[a-z0-9-]+$/),
  name: z.string(),
  status: z.enum(['pilot', 'active', 'paused', 'disabled']),
  brand_name: z.string(),
  brand_name_is_final: z.boolean().default(false),
  site_url: z.string().url(),
  canonical_domain: z.string().nullable(),
  markets: z.array(z.string().length(2)),
  languages: z.array(z.string()),
  timezone: z.string(),
  business_model: z.string(),
  primary_conversion: z.string(),
  secondary_conversions: z.array(z.string()).default([]),
  product_focus: z.string().nullable().default(null),
  publication_mode: z.enum(['pull_request_review', 'report_only']),
  paid_services_enabled: z.boolean().default(false),
  monthly_incremental_api_budget_usd: z.number().min(0).default(0),
  indexing: z.object({
    expected_indexable: z.boolean(),
    note: z.string().optional(),
  }),
  catalog: z.object({
    verified_inventory: z.boolean().default(false),
    note: z.string().optional(),
    product_path: z.string(), // regex on pathname
    hub_path: z.string().optional(),
  }),
  page_types: z.record(z.string(), z.string()).default({}), // name -> pathname regex
  required_disclosures: z.record(z.string(), z.array(z.string())).default({}), // locale -> any-of patterns
  cta_patterns: z.array(z.string()).default([]),
  ai: z.object({
    enabled: z.boolean().default(false),
    model: z.string().default('claude-opus-5-5'),
    daily_budget_usd: z.number().min(0).default(0),
    monthly_budget_usd: z.number().min(0).default(0),
    max_calls_per_run: z.number().int().min(0).default(0),
  }),
  connectors: z.object({
    site_crawler: z.object({ enabled: z.boolean(), max_pages: z.number().int().default(200), concurrency: z.number().int().default(3) }),
    gsc: z.object({ enabled: z.boolean(), property: z.string().nullable(), backfill_days: z.number().int().default(90), inspect_sample: z.number().int().default(10) }),
    ga4: z.object({ enabled: z.boolean(), property_id_env: z.string(), whatsapp_event: z.string(), reservation_event: z.string() }),
    pagespeed: z.object({ enabled: z.boolean(), sample: z.number().int().default(4) }),
    event_calendar: z.object({ enabled: z.boolean(), file: z.string(), lookahead_days: z.number().int().default(60) }),
    crm_manual: z.object({ enabled: z.boolean() }),
    competitor_pages: z.object({ enabled: z.boolean(), urls: z.array(z.string().url()).default([]) }),
  }),
  thresholds: z.object({
    stale_after_days: z.record(z.string(), z.number()),
    min_impressions_for_ctr_test: z.number().default(100),
    striking_distance: z.tuple([z.number(), z.number()]).default([11, 20]),
    min_weeks_before_evaluation: z.number().default(4),
    max_ideas_per_run: z.number().int().default(8),
  }),
  event_relevance: z.object({
    relevant_topics: z.array(z.string()),
    keyword_templates: z.record(z.string(), z.array(z.string())), // language -> templates with {city} {event} {brand}
  }),
  lexicon: Lexicon,
  kpis: z.object({
    north_star: Metric,
    primary: Metric,
    leading: z.array(Metric),
    diagnostics: z.array(Metric),
    guardrails: z.array(Metric),
  }),
  qualified_inquiry_definition: z.string(),
});
export type ProjectConfig = z.infer<typeof ProjectConfig>;

export const GlobalConfig = z.object({
  engine_version: z.string(),
  timezone: z.string(),
  projects: z.array(z.object({ id: z.string(), enabled: z.boolean() })),
  portfolio: z.object({ monthly_ai_budget_usd: z.number().min(0), monthly_ci_minutes_budget: z.number() }),
  schedule: z.record(z.string(), z.string()),
});
export type GlobalConfig = z.infer<typeof GlobalConfig>;

export function repoRoot(): string {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    if (existsSync(path.join(dir, 'config', 'global.yaml'))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error('cannot locate repository root (config/global.yaml)');
}

export function loadGlobalConfig(root = repoRoot()): GlobalConfig {
  return GlobalConfig.parse(parse(readFileSync(path.join(root, 'config', 'global.yaml'), 'utf8')));
}

export function projectDir(id: string, root = repoRoot()) {
  return path.join(root, 'projects', id);
}

export function loadProjectConfig(id: string, root = repoRoot()): ProjectConfig {
  const raw = parse(readFileSync(path.join(projectDir(id, root), 'config.yaml'), 'utf8'));
  return ProjectConfig.parse(raw);
}

export function listProjectIds(root = repoRoot()): string[] {
  return readdirSync(path.join(root, 'projects')).filter((d) => existsSync(path.join(root, 'projects', d, 'config.yaml'))).sort();
}

export function readProjectYaml<T>(id: string, rel: string, root = repoRoot()): T | null {
  const p = path.join(projectDir(id, root), rel);
  return existsSync(p) ? (parse(readFileSync(p, 'utf8')) as T) : null;
}

export const hashOf = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

/** Minimal shape for disabled/reserved projects. */
export const ReservedProject = z.object({
  project_id: z.string(),
  name: z.string(),
  status: z.literal('disabled'),
  note: z.string().optional(),
});
