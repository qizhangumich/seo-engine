import { createHash } from 'node:crypto';
import { j, isoDate, type Q } from '../db';
import { addKnowledge, audit, insertIdea, setActionStatus } from '../repo';
import type { RunContext } from '../context';
import { gscTotals } from '../metrics';

/**
 * Experiment log and outcome handling (spec §8, §8.4 steps 6-8).
 * - Every outcome (positive, negative, inconclusive) becomes a knowledge-base lesson.
 * - Only a SUCCESSFUL outcome proposes an expansion, and that expansion is itself a hypothesis that
 *   must be validated and approved. Failed or inconclusive results never trigger scaling.
 */
export async function createExperiment(q: Q, projectId: string, e: {
  idea_id?: string | null; action_id?: string | null; hypothesis: string; keyword_cluster?: string | null; changed_urls: string[];
  baseline: Record<string, unknown>; observation_start: string; observation_end: string; synthetic?: boolean;
}, actor: string): Promise<string> {
  const [r] = await q.query<{ id: string }>(
    `insert into experiments (project_id, idea_id, action_id, hypothesis, keyword_cluster, changed_urls, baseline, observation_start, observation_end, status, synthetic)
     values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,'measuring',$10) returning id`,
    [projectId, e.idea_id ?? null, e.action_id ?? null, e.hypothesis, e.keyword_cluster ?? null, j(e.changed_urls), j(e.baseline), e.observation_start, e.observation_end, e.synthetic ?? false]);
  if (e.action_id) {
    await q.query('update actions set experiment_id = $1, updated_at = now() where id = $2 and project_id = $3', [r.id, e.action_id, projectId]);
    await setActionStatus(q, projectId, e.action_id, 'measuring', actor);
  }
  if (e.idea_id) await q.query('update ideas set experiment_id = $1 where id = $2 and project_id = $3', [r.id, e.idea_id, projectId]);
  await audit(q, actor, projectId, 'create', 'experiment', r.id, { synthetic: e.synthetic ?? false });
  return r.id;
}

export async function recordExperimentOutcome(q: Q, projectId: string, experimentId: string, outcome: 'successful' | 'unsuccessful' | 'inconclusive',
  result: { summary: string; metrics?: Record<string, unknown>; method: string }, actor: string) {
  const [e] = await q.query<{ id: string; idea_id: string | null; action_id: string | null; hypothesis: string; keyword_cluster: string | null; changed_urls: string[]; synthetic: boolean; status: string; observation_start: unknown; observation_end: unknown }>(
    'select * from experiments where id = $1 and project_id = $2', [experimentId, projectId]);
  if (!e) throw new Error('experiment not found in project');
  if (e.status === 'completed') throw new Error('experiment already has an outcome');
  await q.query("update experiments set status = 'completed', outcome = $1, result = $2::jsonb, updated_at = now() where id = $3 and project_id = $4",
    [outcome, j(result), experimentId, projectId]);
  if (e.action_id) await setActionStatus(q, projectId, e.action_id, outcome, actor);
  if (e.idea_id) await q.query('update ideas set outcome = $1, updated_at = now() where id = $2 and project_id = $3', [outcome, e.idea_id, projectId]);

  const lessonId = await addKnowledge(q, projectId, {
    kind: 'experiment_result',
    title: `${outcome.toUpperCase()}: ${e.hypothesis}`.slice(0, 200),
    body: `${result.summary}\n\nWindow: ${isoDate(e.observation_start)} to ${isoDate(e.observation_end)}. Method: ${result.method}. ` +
      (outcome === 'successful' ? 'Association observed; causality not proven.' : outcome === 'unsuccessful' ? 'Do not scale this pattern without new evidence.' : 'Inconclusive: no scaling; consider a longer window or a clearer test.'),
    status: 'verified', provenance: { source: 'measured', observed_at: new Date().toISOString(), method: result.method }, confidence: outcome === 'inconclusive' ? 'low' : 'medium',
    synthetic: e.synthetic,
  }, actor);

  let expansionIdeaId: string | null = null;
  if (outcome === 'successful' && e.keyword_cluster) {
    expansionIdeaId = await insertIdea(q, {
      project_id: projectId, knowledge_refs: [lessonId], title: `Expand proven cluster: ${e.keyword_cluster}`,
      keyword_cluster: e.keyword_cluster, rationale: `Experiment "${e.hypothesis}" was successful. Investigate related references, the Arabic equivalents and adjacent intents in the same cluster.`,
      why_now: 'Measured success; expansion compounds a validated pattern.', counterevidence: 'One success does not prove causality or transfer to adjacent references; validate inventory and demand first. No-action option: keep measuring.',
      evidence_status: 'measured', evidence: [{ type: 'experiment', experiment_id: experimentId, summary: result.summary, metrics: result.metrics ?? {} }],
      supply_fit: 'unknown', proposed_action: 'expand_cluster', cheapest_test: 'Validate inventory and query demand for 3-5 adjacent references before any page work.',
      confidence: 'medium', effort: 'medium', score: null, score_missing: ['verified_supply', 'measured_demand_for_expansion'],
      generator: 'rule:expansion_v1', synthetic: e.synthetic, fingerprint: createHash('sha256').update(`expand:${experimentId}`).digest('hex').slice(0, 32),
    });
  }
  return { lessonId, expansionIdeaId };
}

/** Evaluate experiments whose window has ended, using GSC clicks on changed URLs vs baseline. */
export async function evaluateDueExperiments(ctx: RunContext) {
  const due = await ctx.db.query<{ id: string; changed_urls: string[]; baseline: { clicks?: number; impressions?: number; days?: number }; observation_start: unknown; observation_end: unknown; synthetic: boolean }>(
    "select * from experiments where project_id = $1 and status = 'measuring' and observation_end < $2 and not synthetic", [ctx.projectId, ctx.now.toISOString().slice(0, 10)]);
  const results: { id: string; outcome: string }[] = [];
  for (const e of due) {
    const end = isoDate(e.observation_end)!, start = isoDate(e.observation_start)!;
    const days = Math.max(1, Math.round((new Date(end).getTime() - new Date(start).getTime()) / 86_400_000));
    const rows = await ctx.db.query<{ clicks: number; impressions: number }>(
      `select coalesce(sum(clicks), 0)::int clicks, coalesce(sum(impressions), 0)::int impressions from gsc_rows
        where project_id = $1 and date between $2 and $3 and page in (select jsonb_array_elements_text($4::jsonb))`,
      [ctx.projectId, start, end, JSON.stringify(e.changed_urls)]);
    const cur = rows[0];
    const base = e.baseline;
    let outcome: 'successful' | 'unsuccessful' | 'inconclusive' = 'inconclusive';
    let why = 'insufficient data';
    if (base.clicks != null && base.days && cur.impressions >= ctx.config.thresholds.min_impressions_for_ctr_test) {
      const baseRate = base.clicks / base.days, curRate = cur.clicks / days;
      const change = baseRate ? (curRate - baseRate) / baseRate : null;
      if (change != null && change >= 0.2) { outcome = 'successful'; why = `daily clicks +${Math.round(change * 100)}%`; }
      else if (change != null && change <= -0.2) { outcome = 'unsuccessful'; why = `daily clicks ${Math.round(change * 100)}%`; }
      else why = 'change within ±20% (noise band)';
    }
    await recordExperimentOutcome(ctx.db, ctx.projectId, e.id, outcome, { summary: why, metrics: { ...cur, days, baseline: base }, method: 'GSC clicks on changed URLs vs pre-period daily rate' }, 'agent:conversion');
    results.push({ id: e.id, outcome });
  }
  return results;
}

/** Baseline helper for new experiments. */
export async function baselineFor(ctx: RunContext, urls: string[], days = 28) {
  const [r] = await ctx.db.query<{ clicks: number; impressions: number; through: unknown }>(
    `select coalesce(sum(clicks), 0)::int clicks, coalesce(sum(impressions), 0)::int impressions, max(date) as through from gsc_rows
      where project_id = $1 and date > (select max(date) from gsc_rows where project_id = $1) - $2::int and page in (select jsonb_array_elements_text($3::jsonb))`,
    [ctx.projectId, days, JSON.stringify(urls)]);
  return r.through ? { clicks: r.clicks, impressions: r.impressions, days, through: isoDate(r.through) } : { clicks: null, impressions: null, days, through: null, note: 'no GSC data: baseline unknown' };
}
export { gscTotals };
