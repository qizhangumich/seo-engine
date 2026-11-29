import { z } from 'zod';
import { j, type Q } from './db';
import { classifyIntent, detectLanguage, normalizeKeyword } from './text';
import { hashOf, type ProjectConfig } from './config';

/** Data access. Every function takes projectId explicitly and filters by it (project isolation). */

export async function audit(q: Q, actor: string, projectId: string | null, action: string, entity: string, entityId: string | null, detail: unknown = {}) {
  await q.query('insert into audit_log (actor, project_id, action, entity, entity_id, detail) values ($1, $2, $3, $4, $5, $6::jsonb)',
    [actor, projectId, action, entity, entityId, j(detail)]);
}

// ---------------------------------------------------------------- projects
export async function syncProject(q: Q, p: { project_id: string; name: string; status: string }, config: unknown) {
  const h = hashOf(config);
  await q.query(
    `insert into projects (id, name, status, config, config_hash, synced_at) values ($1, $2, $3, $4::jsonb, $5, now())
     on conflict (id) do update set name = excluded.name, status = excluded.status, config = excluded.config,
       config_hash = excluded.config_hash, synced_at = now()`,
    [p.project_id, p.name, p.status, j(config), h]);
}

export async function getProjectConfig(q: Q, projectId: string): Promise<ProjectConfig | null> {
  const [r] = await q.query<{ config: ProjectConfig; status: string }>('select config, status from projects where id = $1', [projectId]);
  return r && r.status !== 'disabled' ? r.config : null;
}

// ---------------------------------------------------------------- keywords
export const KEYWORD_STATUSES = ['proposed', 'researching', 'validated', 'prioritized', 'testing', 'scaling', 'paused', 'rejected', 'expired', 'archived'] as const;
export const KeywordInput = z.object({
  keyword: z.string().trim().min(2).max(120),
  language: z.enum(['en', 'ar']).optional(),
  country: z.string().trim().length(2).toUpperCase().nullable().optional(),
  target_url: z.string().trim().url().max(500).nullable().optional(),
  context: z.string().trim().max(1000).nullable().optional(),
  source: z.enum(['gsc_observed', 'owner', 'ai_candidate', 'agent_rule', 'import']),
  status: z.enum(KEYWORD_STATUSES).optional(),
  cluster: z.string().max(120).nullable().optional(),
});
export type KeywordInput = z.input<typeof KeywordInput>;

export async function upsertKeyword(q: Q, projectId: string, input: KeywordInput, actor: string, lex?: ProjectConfig['lexicon']) {
  const k = KeywordInput.parse(input);
  const language = k.language ?? detectLanguage(k.keyword);
  const cls = lex ? classifyIntent(k.keyword, lex) : null;
  const country = k.country ?? (cls?.facets.regions.length === 1 ? cls.facets.regions[0] : null);
  const rows = await q.query<{ id: string }>(
    `insert into keywords (project_id, keyword, normalized, language, country, intent, cluster, target_url, source, status, context, created_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     on conflict (project_id, normalized, language, coalesce(country, '*')) do nothing returning id`,
    [projectId, k.keyword, normalizeKeyword(k.keyword), language, country, cls?.intent ?? 'unknown', k.cluster ?? cls?.cluster ?? null,
      k.target_url ?? null, k.source, k.status ?? 'proposed', k.context ?? null, actor]);
  if (rows[0]) {
    await q.query("insert into keyword_events (keyword_id, project_id, actor, to_status, reason_code, note) values ($1, $2, $3, $4, 'created', $5)",
      [rows[0].id, projectId, actor, k.status ?? 'proposed', k.source]);
    return { id: rows[0].id, created: true };
  }
  const [existing] = await q.query<{ id: string }>(
    "select id from keywords where project_id = $1 and normalized = $2 and language = $3 and coalesce(country, '*') = coalesce($4, '*')",
    [projectId, normalizeKeyword(k.keyword), language, country]);
  return { id: existing.id, created: false };
}

export async function setKeywordStatus(q: Q, projectId: string, id: string, to: (typeof KEYWORD_STATUSES)[number], actor: string, reasonCode: string, note?: string) {
  const [cur] = await q.query<{ status: string }>('select status from keywords where id = $1 and project_id = $2', [id, projectId]);
  if (!cur) throw new Error('keyword not found in project');
  if (cur.status === to) return;
  await q.query('update keywords set status = $1, updated_at = now() where id = $2 and project_id = $3', [to, id, projectId]);
  await q.query('insert into keyword_events (keyword_id, project_id, actor, from_status, to_status, reason_code, note) values ($1, $2, $3, $4, $5, $6, $7)',
    [id, projectId, actor, cur.status, to, reasonCode, note ?? null]);
}

export async function updateKeyword(q: Q, projectId: string, id: string, f: { target_url?: string | null; context?: string | null; next_action?: string | null; country?: string | null; cluster?: string | null }, actor: string) {
  const r = await q.query(
    `update keywords set target_url = coalesce($3, target_url), context = coalesce($4, context), next_action = coalesce($5, next_action),
       cluster = coalesce($6, cluster), updated_at = now() where id = $1 and project_id = $2 returning id`,
    [id, projectId, f.target_url ?? null, f.context ?? null, f.next_action ?? null, f.cluster ?? null]);
  if (!r.length) throw new Error('keyword not found in project');
  await audit(q, actor, projectId, 'update', 'keyword', id, f);
}

// ---------------------------------------------------------------- ideas
export interface IdeaInput {
  project_id: string; signal_id?: string | null; knowledge_refs?: string[]; title: string; keyword_cluster?: string | null;
  keywords?: { keyword: string; language: string; country?: string | null }[]; country?: string | null; language?: string | null; intent?: string | null;
  rationale: string; why_now?: string | null; counterevidence?: string | null;
  evidence_status: 'measured' | 'estimated' | 'hypothesis' | 'missing'; evidence?: unknown[];
  supply_fit: 'verified' | 'partial' | 'none' | 'unknown'; target_url?: string | null;
  proposed_action: 'research' | 'improve_page' | 'create_page' | 'no_action' | 'collect_evidence' | 'expand_cluster';
  cheapest_test?: string | null; confidence: 'low' | 'medium' | 'high'; effort: 'low' | 'medium' | 'high';
  score: number | null; score_missing: string[]; expires_at?: string | null; generator: string; synthetic?: boolean; fingerprint: string;
}

export async function insertIdea(q: Q, i: IdeaInput): Promise<string | null> {
  const r = await q.query<{ id: string }>(
    `insert into ideas (project_id, signal_id, knowledge_refs, title, keyword_cluster, keywords, country, language, intent, rationale, why_now,
       counterevidence, evidence_status, evidence, supply_fit, target_url, proposed_action, cheapest_test, confidence, effort, score,
       score_missing, expires_at, generator, synthetic, fingerprint)
     values ($1,$2,$3::jsonb,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17,$18,$19,$20,$21,$22::jsonb,$23,$24,$25,$26)
     on conflict (project_id, fingerprint) do nothing returning id`,
    [i.project_id, i.signal_id ?? null, j(i.knowledge_refs ?? []), i.title, i.keyword_cluster ?? null, j(i.keywords ?? []), i.country ?? null,
      i.language ?? null, i.intent ?? null, i.rationale, i.why_now ?? null, i.counterevidence ?? null, i.evidence_status, j(i.evidence ?? []),
      i.supply_fit, i.target_url ?? null, i.proposed_action, i.cheapest_test ?? null, i.confidence, i.effort, i.score, j(i.score_missing),
      i.expires_at ?? null, i.generator, i.synthetic ?? false, i.fingerprint]);
  return r[0]?.id ?? null;
}

export const IDEA_DECISIONS = ['approved', 'rejected', 'deferred', 'research_requested'] as const;

/**
 * Owner decision on an idea. Feedback is persisted as structured data. Approval puts an action in the
 * review backlog and moves the idea's keywords to "researching"; it never publishes anything.
 */
export async function decideIdea(q: Q, projectId: string, ideaId: string, decision: (typeof IDEA_DECISIONS)[number], reason: string | null, actor: string, lex?: ProjectConfig['lexicon']) {
  const [idea] = await q.query<{ id: string; title: string; proposed_action: string; rationale: string; evidence: unknown[]; keywords: { keyword: string; language: string; country?: string | null }[]; confidence: string; target_url: string | null; synthetic: boolean }>(
    'select * from ideas where id = $1 and project_id = $2', [ideaId, projectId]);
  if (!idea) throw new Error('idea not found in project');
  await q.query('update ideas set approval_state = $1, updated_at = now() where id = $2 and project_id = $3', [decision, ideaId, projectId]);
  await q.query('insert into idea_feedback (idea_id, project_id, actor, decision, reason) values ($1, $2, $3, $4, $5)', [ideaId, projectId, actor, decision, reason]);
  await audit(q, actor, projectId, `idea_${decision}`, 'idea', ideaId, { reason });
  let actionId: string | null = null;
  if (decision === 'approved' || decision === 'research_requested') {
    const research = decision === 'research_requested' || idea.proposed_action === 'research' || idea.proposed_action === 'collect_evidence';
    actionId = await createAction(q, {
      project_id: projectId, agent: research ? 'demand' : 'content', title: idea.title,
      evidence: idea.evidence, hypothesis: idea.rationale,
      action: research ? `Research demand, supply fit and intent for: ${idea.title}` : `${idea.proposed_action.replace('_', ' ')}: ${idea.title}`,
      expected_outcome: 'Validated evidence or a reviewed change proposal; no publication without PR review',
      risk: research ? 'low' : 'medium', approval_required: !research, status: decision === 'approved' ? 'approved' : 'proposed',
      validation: research ? 'Evidence recorded in the knowledge base with sources' : 'PR review, factual-claim validation, structured-data test',
      rollback: research ? 'n/a (no site change)' : 'Revert the PR', idea_id: ideaId, fingerprint: `idea:${ideaId}`,
    });
    for (const k of idea.keywords ?? []) {
      const { id } = await upsertKeyword(q, projectId, { keyword: k.keyword, language: k.language as 'en' | 'ar', country: k.country ?? null, source: 'ai_candidate', context: `from approved idea: ${idea.title}`.slice(0, 1000) }, actor, lex);
      const [cur] = await q.query<{ status: string }>('select status from keywords where id = $1', [id]);
      if (cur.status === 'proposed') await setKeywordStatus(q, projectId, id, 'researching', actor, 'idea_approved', ideaId);
    }
  }
  return { actionId };
}

// ---------------------------------------------------------------- actions (task contract)
export interface ActionInput {
  project_id: string; agent: string; title: string; evidence?: unknown; hypothesis?: string | null; action: string; expected_outcome?: string | null;
  risk: 'low' | 'medium' | 'high'; approval_required: boolean; status?: string; cost?: unknown; validation?: string | null; rollback?: string | null;
  idea_id?: string | null; experiment_id?: string | null; pr_url?: string | null; fingerprint: string;
}
export async function createAction(q: Q, a: ActionInput): Promise<string | null> {
  const r = await q.query<{ id: string }>(
    `insert into actions (project_id, agent, title, evidence, hypothesis, action, expected_outcome, risk, approval_required, status, cost,
       validation, rollback, idea_id, experiment_id, pr_url, fingerprint)
     values ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16,$17)
     on conflict (project_id, fingerprint) do nothing returning id`,
    [a.project_id, a.agent, a.title, j(a.evidence ?? []), a.hypothesis ?? null, a.action, a.expected_outcome ?? null, a.risk, a.approval_required,
      a.status ?? 'proposed', j(a.cost ?? { usd: 0 }), a.validation ?? null, a.rollback ?? null, a.idea_id ?? null, a.experiment_id ?? null,
      a.pr_url ?? null, a.fingerprint]);
  return r[0]?.id ?? null;
}

export const ACTION_STATUSES = ['proposed', 'approved', 'in_progress', 'deployed', 'measuring', 'successful', 'unsuccessful', 'inconclusive', 'rolled_back', 'rejected', 'cancelled'] as const;
export async function setActionStatus(q: Q, projectId: string, id: string, status: (typeof ACTION_STATUSES)[number], actor: string, prUrl?: string | null) {
  const r = await q.query('update actions set status = $1, pr_url = coalesce($4, pr_url), updated_at = now() where id = $2 and project_id = $3 returning id',
    [status, id, projectId, prUrl ?? null]);
  if (!r.length) throw new Error('action not found in project');
  await audit(q, actor, projectId, 'status', 'action', id, { status, prUrl });
}

// ---------------------------------------------------------------- knowledge
export const KnowledgeInput = z.object({
  kind: z.enum(['product_fact', 'customer_question', 'market_observation', 'event', 'experiment_result', 'owner_note', 'lesson', 'competitor_observation']),
  title: z.string().trim().min(3).max(200),
  body: z.string().trim().min(1).max(5000),
  status: z.enum(['verified', 'hypothesis']),
  provenance: z.object({ source: z.string().min(1), url: z.string().url().nullable().optional(), observed_at: z.string(), method: z.string().optional() }),
  confidence: z.enum(['low', 'medium', 'high']),
  expires_at: z.string().nullable().optional(),
  synthetic: z.boolean().optional(),
  supersedes: z.string().uuid().nullable().optional(),
});
export async function addKnowledge(q: Q, projectId: string, input: z.input<typeof KnowledgeInput>, actor: string): Promise<string> {
  const k = KnowledgeInput.parse(input);
  if (k.status === 'verified' && !k.provenance.url && k.provenance.source !== 'owner' && k.provenance.source !== 'measured') {
    throw new Error('verified knowledge needs a source URL, owner attestation or measured data');
  }
  const [r] = await q.query<{ id: string }>(
    `insert into knowledge (project_id, kind, title, body, status, provenance, confidence, expires_at, synthetic, supersedes, created_by)
     values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11) returning id`,
    [projectId, k.kind, k.title, k.body, k.status, j(k.provenance), k.confidence, k.expires_at ?? null, k.synthetic ?? false, k.supersedes ?? null, actor]);
  if (k.supersedes) await q.query("update knowledge set status = 'corrected', updated_at = now() where id = $1 and project_id = $2", [k.supersedes, projectId]);
  await audit(q, actor, projectId, 'create', 'knowledge', r.id, { kind: k.kind, status: k.status });
  return r.id;
}
export async function archiveKnowledge(q: Q, projectId: string, id: string, actor: string) {
  const r = await q.query("update knowledge set status = 'archived', updated_at = now() where id = $1 and project_id = $2 returning id", [id, projectId]);
  if (!r.length) throw new Error('knowledge not found in project');
  await audit(q, actor, projectId, 'archive', 'knowledge', id);
}

// ---------------------------------------------------------------- leads (manual aggregates only)
export const LeadInput = z.object({
  period_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  period_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  qualified_inquiries: z.number().int().min(0).nullable(),
  orders: z.number().int().min(0).nullable(),
  contribution_profit: z.number().nullable(),
  currency: z.string().length(3).nullable(),
  attribution_note: z.string().max(500).nullable(),
});
export async function upsertLeadAggregate(q: Q, projectId: string, input: z.input<typeof LeadInput>, actor: string) {
  const l = LeadInput.parse(input);
  await q.query(
    `insert into lead_aggregates (project_id, period_start, period_end, qualified_inquiries, orders, contribution_profit, currency, attribution_note, entered_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     on conflict (project_id, period_start, period_end) do update set qualified_inquiries = excluded.qualified_inquiries, orders = excluded.orders,
       contribution_profit = excluded.contribution_profit, currency = excluded.currency, attribution_note = excluded.attribution_note,
       entered_by = excluded.entered_by, entered_at = now()`,
    [projectId, l.period_start, l.period_end, l.qualified_inquiries, l.orders, l.contribution_profit, l.currency, l.attribution_note, actor]);
  await audit(q, actor, projectId, 'upsert', 'lead_aggregate', `${l.period_start}..${l.period_end}`, { qualified_inquiries: l.qualified_inquiries, orders: l.orders });
}

// ---------------------------------------------------------------- connectors & run requests
export async function setConnectorStatus(q: Q, projectId: string, connector: string, s: { enabled: boolean; status: string; message?: string | null; success?: boolean; latestDataDate?: string | null }) {
  await q.query(
    `insert into connector_status (project_id, connector, enabled, status, message, last_attempt_at, last_success_at, latest_data_date)
     values ($1, $2, $3, $4, $5, now(), case when $6 then now() end, $7)
     on conflict (project_id, connector) do update set enabled = excluded.enabled, status = excluded.status, message = excluded.message,
       last_attempt_at = now(), last_success_at = coalesce(excluded.last_success_at, connector_status.last_success_at),
       latest_data_date = coalesce(excluded.latest_data_date, connector_status.latest_data_date)`,
    [projectId, connector, s.enabled, s.status, s.message ?? null, s.success ?? false, s.latestDataDate ?? null]);
}

/** Manual "run analysis now": at most one queued request per project and one per 10 minutes (duplicate-run protection). */
export async function requestRun(q: Q, projectId: string, kind: 'analysis' | 'daily', actor: string): Promise<{ id: string } | { error: 'duplicate' | 'rate_limited' }> {
  const [open] = await q.query("select 1 from run_requests where project_id = $1 and status in ('queued', 'dispatched', 'running')", [projectId]);
  if (open) return { error: 'duplicate' };
  const [recent] = await q.query("select 1 from run_requests where project_id = $1 and requested_at > now() - interval '10 minutes'", [projectId]);
  if (recent) return { error: 'rate_limited' };
  const [r] = await q.query<{ id: string }>('insert into run_requests (project_id, kind, requested_by) values ($1, $2, $3) returning id', [projectId, kind, actor]);
  await audit(q, actor, projectId, 'request_run', 'run_request', r.id, { kind });
  return r;
}
