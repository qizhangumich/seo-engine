import { describe, it, expect } from 'vitest';
import {
  upsertKeyword, decideIdea, ingestSignals, createUser, login, userFromSession, authorize, AuthError, computeKpis, upsertLeadAggregate,
  registerConnector, syncConnectorRegistry, addKnowledge, requestRun, callAi, budgetStatus, freshnessOf, loadProjectConfig, setConnectorStatus,
} from '@seo/shared';
import { runOpportunityDiscovery } from '@seo/shared/agents/opportunity';
import { createExperiment, recordExperimentOutcome } from '@seo/shared/agents/experiments';
import { z } from 'zod';
import { freshDb, tempDir, ctxFor, syntheticEvent, addTestProject, NOW, ROOT, fixtureFetch } from './helpers';
import { runProject } from '../orchestrator/scheduler';

const OPP = { portfolioMonthlyAiCap: 0 };

describe('Phase 1 acceptance (spec §8.3)', () => {
  it('owner adds a keyword and it survives a restart', async () => {
    const dir = tempDir();
    let db = await freshDb(dir);
    await upsertKeyword(db, '01-watches', { keyword: 'Franck Muller Vanguard Riyadh', source: 'owner', context: 'owner test' }, 'owner@test', loadProjectConfig('01-watches', ROOT).lexicon);
    await db.close();
    db = await freshDb(dir);
    const rows = await db.query<{ keyword: string; country: string; intent: string; status: string }>("select * from keywords where project_id = '01-watches' and source = 'owner' and keyword like '%Riyadh'");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ country: 'SA', intent: 'commercial', status: 'proposed' });
    await db.close();
  });

  it('a synthetic event signal yields evidence-labelled EN and AR ideas with unknown score', async () => {
    const db = await freshDb();
    const r = await ingestSignals(db, '01-watches', [syntheticEvent()]);
    expect(r.inserted).toHaveLength(1);
    await runOpportunityDiscovery(ctxFor(db), OPP);
    const ideas = await db.query<{ language: string; evidence_status: string; synthetic: boolean; score: unknown; score_missing: string[]; counterevidence: string; keywords: { keyword: string }[]; proposed_action: string }>(
      "select * from ideas where project_id = '01-watches' and signal_id = $1 order by language", [r.inserted[0]]);
    expect(ideas.map((i) => i.language)).toEqual(['ar', 'en']);
    for (const i of ideas) {
      expect(i).toMatchObject({ evidence_status: 'hypothesis', synthetic: true, score: null, proposed_action: 'research' });
      expect(i.score_missing).toContain('measured_demand');
      expect(i.counterevidence).toMatch(/not evidence of search demand/i);
      expect(i.counterevidence).toMatch(/No-action option/);
    }
    expect(ideas[0].keywords.every((k) => /[؀-ۿ]/.test(k.keyword))).toBe(true);
    expect(ideas[1].keywords.some((k) => k.keyword.includes('Abu Dhabi'))).toBe(true);
    // duplicate signal is deduplicated
    expect((await ingestSignals(db, '01-watches', [syntheticEvent()])).duplicates).toBe(1);
    await db.close();
  });

  it('owner approve/reject feedback persists and approval enters the review backlog', async () => {
    const db = await freshDb();
    await ingestSignals(db, '01-watches', [syntheticEvent()]);
    await runOpportunityDiscovery(ctxFor(db), OPP);
    const [a, b] = await db.query<{ id: string }>("select id from ideas where project_id = '01-watches' order by language");
    await decideIdea(db, '01-watches', a.id, 'approved', 'worth a look before the race', 'owner@test', loadProjectConfig('01-watches', ROOT).lexicon);
    await decideIdea(db, '01-watches', b.id, 'rejected', 'Arabic angle not relevant', 'owner@test');
    const fb = await db.query<{ decision: string; reason: string }>('select decision, reason from idea_feedback order by id');
    expect(fb).toEqual([{ decision: 'approved', reason: 'worth a look before the race' }, { decision: 'rejected', reason: 'Arabic angle not relevant' }]);
    const actions = await db.query<{ status: string; idea_id: string; agent: string }>("select status, idea_id, agent from actions where idea_id is not null");
    expect(actions).toEqual([{ status: 'approved', idea_id: a.id, agent: 'demand' }]);
    const kw = await db.query<{ status: string; intent: string }>("select status, intent from keywords where source = 'ai_candidate'");
    expect(kw.length).toBeGreaterThan(0);
    expect(kw.some((k) => k.intent !== 'unknown')).toBe(true);
    expect(kw.every((k) => k.status === 'researching')).toBe(true);
    await db.close();
  });

  it('a simulated experiment outcome updates the knowledge base; only success proposes expansion', async () => {
    const db = await freshDb();
    const mk = (h: string) => createExperiment(db, '01-watches', { hypothesis: h, keyword_cluster: 'brand:vanguard', changed_urls: ['https://x.test/a'], baseline: { clicks: 10, days: 28 }, observation_start: '2026-10-01', observation_end: '2026-10-29', synthetic: true }, 'test');
    const ok = await recordExperimentOutcome(db, '01-watches', await mk('SYNTHETIC: better Vanguard titles'), 'successful', { summary: 'clicks +35%', method: 'synthetic' }, 'test');
    const bad = await recordExperimentOutcome(db, '01-watches', await mk('SYNTHETIC: longer descriptions'), 'unsuccessful', { summary: 'clicks -25%', method: 'synthetic' }, 'test');
    const inc = await recordExperimentOutcome(db, '01-watches', await mk('SYNTHETIC: new H1'), 'inconclusive', { summary: 'within noise', method: 'synthetic' }, 'test');
    expect(ok.expansionIdeaId).toBeTruthy();
    expect(bad.expansionIdeaId).toBeNull();
    expect(inc.expansionIdeaId).toBeNull();
    const kb = await db.query<{ title: string; synthetic: boolean; kind: string }>("select title, synthetic, kind from knowledge where kind = 'experiment_result' order by created_at");
    expect(kb).toHaveLength(3);
    expect(kb.every((k) => k.synthetic)).toBe(true);
    const [exp] = await db.query<{ proposed_action: string; evidence_status: string; score: unknown }>('select proposed_action, evidence_status, score from ideas where id = $1', [ok.expansionIdeaId]);
    expect(exp).toMatchObject({ proposed_action: 'expand_cluster', evidence_status: 'measured', score: null });
    await db.close();
  });

  it('dashboard KPIs show unknown (not zero) when CRM data is missing, and measured once entered', async () => {
    const db = await freshDb();
    const cfg = loadProjectConfig('01-watches', ROOT);
    let k = await computeKpis(db, '01-watches', cfg, NOW);
    for (const id of ['seo_contribution_profit', 'qualified_inquiries_week', 'impressions', 'whatsapp_clicks_organic']) {
      const v = k.find((x) => x.def.id === id)!;
      expect(v.value).toBeNull();
      expect(v.state).toBe('unknown');
      expect(v.reason).toBeTruthy();
    }
    await upsertLeadAggregate(db, '01-watches', { period_start: '2026-11-16', period_end: '2026-11-22', qualified_inquiries: 3, orders: null, contribution_profit: null, currency: null, attribution_note: 'SYNTHETIC test' }, 'owner@test');
    await setConnectorStatus(db, '01-watches', 'crm_manual', { enabled: true, status: 'ok', success: true, latestDataDate: '2026-11-22' });
    k = await computeKpis(db, '01-watches', cfg, NOW);
    expect(k.find((x) => x.def.id === 'qualified_inquiries_week')!.value).toBe(3);
    expect(k.find((x) => x.def.id === 'seo_contribution_profit')!.value).toBeNull(); // never inferred from inquiries/clicks
    await db.close();
  });

  it('project isolation and authorization: unauthorized access fails', async () => {
    const db = await freshDb();
    const other = await addTestProject(db);
    await createUser(db, 'viewer@test', 'correct horse battery', 'viewer', ['01-watches']);
    await createUser(db, 'editor@test', 'correct horse battery', 'editor', [other]);
    const s = await login(db, 'viewer@test', 'correct horse battery', '1.2.3.4');
    expect('token' in s).toBe(true);
    const viewer = await userFromSession(db, (s as { token: string }).token);
    expect(viewer?.role).toBe('viewer');
    await expect(authorize(db, null, '01-watches', 'read')).rejects.toThrow(AuthError);
    await expect(authorize(db, viewer, other, 'read')).rejects.toThrow('forbidden');
    await expect(authorize(db, viewer, '01-watches', 'write')).rejects.toThrow('forbidden');
    await expect(authorize(db, viewer, '01-watches', 'read')).resolves.toBeTruthy();
    expect(await userFromSession(db, 'forged-token')).toBeNull();
    // repository functions refuse cross-project ids
    const { id } = await upsertKeyword(db, '01-watches', { keyword: 'Franck Muller Casablanca', source: 'owner' }, 'x');
    const { setKeywordStatus } = await import('@seo/shared');
    await expect(setKeywordStatus(db, other, id, 'archived', 'x', 'test')).rejects.toThrow('not found in project');
    // brute-force protection
    for (let i = 0; i < 5; i++) await login(db, 'viewer@test', 'wrong password!!', '5.6.7.8');
    expect(await login(db, 'viewer@test', 'correct horse battery', '5.6.7.8')).toEqual({ error: 'rate_limited' });
    await db.close();
  });

  it('AI budget cap: off by default, enforced when on, cache hits are free', async () => {
    const db = await freshDb();
    const base = loadProjectConfig('01-watches', ROOT);
    const schema = z.object({ ok: z.boolean() });
    const call = { task: 't', system: 's', user: 'u', schema, maxTokens: 100 };
    let calls = 0;
    const client = { create: async () => { calls++; return { stop_reason: 'end_turn', content: [{ type: 'text', text: '{"ok":true}' }], usage: { input_tokens: 1000, output_tokens: 100 } }; } };
    expect(await callAi(db, '01-watches', base, { ANTHROPIC_API_KEY: 'test' }, 10, call, { calls: 0 }, client)).toMatchObject({ ok: false });
    const on = { ...base, ai: { ...base.ai, enabled: true, daily_budget_usd: 0.01, monthly_budget_usd: 1, max_calls_per_run: 5 } };
    const r1 = await callAi(db, '01-watches', on, { ANTHROPIC_API_KEY: 'test' }, 10, call, { calls: 0 }, client);
    expect(r1).toEqual({ ok: true, data: { ok: true }, cached: false });
    const r2 = await callAi(db, '01-watches', on, { ANTHROPIC_API_KEY: 'test' }, 10, call, { calls: 0 }, client);
    expect(r2).toMatchObject({ ok: true, cached: true });
    expect(calls).toBe(1);
    // spend reaches the daily cap -> fallback to deterministic
    await db.query("insert into ai_usage (project_id, task, model, cost_usd) values ('01-watches', 'x', 'claude-opus-5-5', 0.02)");
    const st = await budgetStatus(db, '01-watches', on, { ANTHROPIC_API_KEY: 'test' }, 10);
    expect(st).toMatchObject({ allowed: false, reason: 'daily AI budget reached' });
    const r3 = await callAi(db, '01-watches', on, { ANTHROPIC_API_KEY: 'test' }, 10, { ...call, user: 'different' }, { calls: 0 }, client);
    expect(r3).toEqual({ ok: false, reason: 'daily AI budget reached' });
    expect(calls).toBe(1);
    await db.close();
  });

  it('stale and missing data are detected, never treated as zero', () => {
    const now = new Date('2026-11-29T00:00:00Z');
    expect(freshnessOf({ connector: 'gsc', enabled: true, status: 'ok', last_success_at: null, latest_data_date: null }, 5, now).state).toBe('missing');
    expect(freshnessOf({ connector: 'gsc', enabled: true, status: 'ok', last_success_at: '2026-11-28T00:00:00Z', latest_data_date: '2026-11-20' }, 5, now)).toEqual({ state: 'stale', ageDays: 9 });
    expect(freshnessOf({ connector: 'gsc', enabled: true, status: 'ok', last_success_at: '2026-11-28T00:00:00Z', latest_data_date: '2026-11-26' }, 5, now).state).toBe('fresh');
    expect(freshnessOf({ connector: 'gsc', enabled: false, status: 'disabled', last_success_at: null, latest_data_date: null }, 5, now).state).toBe('disabled');
  });
});

describe('Living dashboard acceptance (spec §8.4)', () => {
  it('a new connector registers without dashboard changes; its signal and an owner idea share one pipeline', async () => {
    const db = await freshDb();
    registerConnector({
      meta: { id: 'test_trends', kind: 'trend', description: 'SYNTHETIC trend feed', auth: { type: 'none', env: [] }, rate_limit: 'n/a', licensing: 'test', cost_estimate: 'free', freshness: 'daily', cadence: 'daily' },
      blocker: () => null, collect: async () => ({ signals: [] }),
    });
    await syncConnectorRegistry(db);
    expect((await db.query("select metadata from connectors where id = 'test_trends'"))).toHaveLength(1);
    await ingestSignals(db, '01-watches', [
      syntheticEvent({ connector: 'test_trends', title: 'SYNTHETIC: gifting season interest in Dubai', topic: 'gifting_season', event_start: null, event_end: null }),
      { connector: 'owner_input', source_name: 'owner@test', observed_at: NOW.toISOString(), geography: ['AE'], topic: 'owner_idea', title: 'Price guide for Franck Muller Vanguard in Dubai', confidence: 'medium' },
    ]);
    await runOpportunityDiscovery(ctxFor(db), OPP);
    const ideas = await db.query<{ generator: string; evidence_status: string }>("select generator, evidence_status from ideas order by generator");
    expect(ideas.map((i) => i.generator)).toEqual(expect.arrayContaining(['rule:owner_v1', 'rule:event_v1']));
    expect(ideas.every((i) => i.evidence_status === 'hypothesis')).toBe(true);
    await db.close();
  });

  it('KPI configuration drives the dashboard without code changes', async () => {
    const db = await freshDb();
    const cfg = loadProjectConfig('01-watches', ROOT);
    const custom = { ...cfg, kpis: { ...cfg.kpis, diagnostics: [...cfg.kpis.diagnostics, { id: 'arabic_share', label: 'Arabic share of clicks', formula: 'ar clicks / all clicks', source: 'gsc', attribution_window: null, baseline: null, target: null, freshness_days: 5, responsible_agent: 'demand' }] } };
    const k = await computeKpis(db, '01-watches', custom, NOW);
    const added = k.find((x) => x.def.id === 'arabic_share')!;
    expect(added).toMatchObject({ level: 'diagnostic', value: null, state: 'unknown' });
    expect(k).toHaveLength(computeCount(cfg) + 1);
    await db.close();
  });

  it('daily run against a (synthetic, offline) site: idempotent, locked, reports concrete next actions', async () => {
    const db = await freshDb();
    const opts = { trigger: 'test' as const, now: NOW, env: {}, fetch: fixtureFetch, root: ROOT, log: () => {} };
    const r1 = await runProject(db, '01-watches', 'daily', opts);
    expect(r1.status).toBe('succeeded');
    const md = (r1 as { markdown: string }).markdown;
    expect(md).toContain('## 3. Top three actions');
    expect(md).toMatch(/Owner decision: when and on which domain to open indexing/);
    expect(md).toMatch(/Qualified organic purchase inquiries per week: unknown/);
    const issues = await db.query<{ code: string }>('select code from site_issues');
    expect(issues.map((i) => i.code)).toEqual(expect.arrayContaining(['robots_disallow_all', 'noindex', 'jsonld_language_mismatch']));
    // idempotent: same day is skipped unless forced
    expect((await runProject(db, '01-watches', 'daily', opts)).status).toBe('skipped');
    // lock: a held lock blocks a concurrent run
    await db.query("insert into locks (name, holder, expires_at) values ('run:01-watches', 'other', now() + interval '10 minutes')");
    const r3 = await runProject(db, '01-watches', 'daily', { ...opts, force: true });
    expect(r3).toMatchObject({ status: 'skipped', reason: 'another run holds the project lock' });
    // disabled projects never run
    expect((await runProject(db, '02-diamonds', 'daily', opts)).status).toBe('skipped');
    await db.close();
  });

  it('manual refresh has duplicate-run protection and rate limiting', async () => {
    const db = await freshDb();
    expect('id' in (await requestRun(db, '01-watches', 'analysis', 'owner@test'))).toBe(true);
    expect(await requestRun(db, '01-watches', 'analysis', 'owner@test')).toEqual({ error: 'duplicate' });
    await db.query("update run_requests set status = 'done'");
    expect(await requestRun(db, '01-watches', 'analysis', 'owner@test')).toEqual({ error: 'rate_limited' });
    await db.close();
  });

  it('verified knowledge requires provenance', async () => {
    const db = await freshDb();
    await expect(addKnowledge(db, '01-watches', { kind: 'product_fact', title: 'Vanguard case size', body: '44mm', status: 'verified', provenance: { source: 'blog', observed_at: '2026-11-29' }, confidence: 'high' }, 'x')).rejects.toThrow('needs a source');
    await expect(addKnowledge(db, '01-watches', { kind: 'product_fact', title: 'Vanguard case size', body: '44mm', status: 'hypothesis', provenance: { source: 'blog', observed_at: '2026-11-29' }, confidence: 'low' }, 'x')).resolves.toBeTruthy();
    await db.close();
  });
});

function computeCount(cfg: ReturnType<typeof loadProjectConfig>) {
  return 2 + cfg.kpis.leading.length + cfg.kpis.diagnostics.length + cfg.kpis.guardrails.length;
}

describe('dashboard user administration', () => {
  it('password reset replaces the hash and ends existing sessions', async () => {
    const { resetPassword } = await import('@seo/shared');
    const db = await freshDb();
    await createUser(db, 'owner@test', 'first password 123', 'owner');
    const s = await login(db, 'owner@test', 'first password 123', '9.9.9.9');
    const token = (s as { token: string }).token;
    expect(await userFromSession(db, token)).not.toBeNull();
    expect(await resetPassword(db, 'owner@test', 'second password 456')).toBe(true);
    expect(await userFromSession(db, token)).toBeNull();
    expect('token' in (await login(db, 'owner@test', 'second password 456', '9.9.9.9'))).toBe(true);
    expect(await resetPassword(db, 'nobody@test', 'whatever password')).toBe(false);
    await db.close();
  });
});

describe('daily retries', () => {
  it('a partial run is retried automatically; a succeeded run is skipped', async () => {
    const db = await freshDb();
    const opts = { trigger: 'test' as const, now: NOW, env: {}, fetch: fixtureFetch, root: ROOT, log: () => {} };
    await db.query("insert into runs (project_id, kind, run_key, trigger, status, started_at) values ('01-watches', 'daily', $1, 'test', 'partial', $2)",
      [NOW.toISOString().slice(0, 10), new Date(NOW.getTime() - 60_000)]);
    expect((await runProject(db, '01-watches', 'daily', opts)).status).toBe('succeeded');
    const again = await runProject(db, '01-watches', 'daily', opts);
    expect(again.status).toBe('skipped');
    await db.close();
  });
});
