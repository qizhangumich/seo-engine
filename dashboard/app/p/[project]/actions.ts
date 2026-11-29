'use server';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import {
  upsertKeyword, setKeywordStatus, updateKeyword, decideIdea, ingestSignals, addKnowledge, archiveKnowledge, setActionStatus, upsertLeadAggregate,
  requestRun, audit, KEYWORD_STATUSES, IDEA_DECISIONS, ACTION_STATUSES, scanConfidential,
} from '@seo/shared';
import { createExperiment, recordExperimentOutcome } from '@seo/shared/agents/experiments';
import { requireProject } from '@/lib/server';

/**
 * Every mutation: authenticate + authorize (write) for the named project, validate input with zod,
 * write with an audit trail, then return to the page. Nothing here publishes to the website.
 */
const str = (fd: FormData, k: string, max = 2000) => { const v = fd.get(k); return v == null ? '' : String(v).trim().slice(0, max); };
const opt = (fd: FormData, k: string, max = 2000) => str(fd, k, max) || null;

async function ctx(fd: FormData) {
  const project = z.string().regex(/^\d{2}-[a-z0-9-]+$/).parse(str(fd, 'project', 60));
  const back = str(fd, 'back', 500);
  const safeBack = back.startsWith(`/p/${project}`) ? back.split('?')[0] : `/p/${project}`;
  const { user, db, config } = await requireProject(project, 'write');
  return { project, user, db, config, done: (m: string): never => redirect(`${safeBack}?m=${encodeURIComponent(m)}`) };
}

export async function addKeywordAction(fd: FormData) {
  const c = await ctx(fd);
  const r = await upsertKeyword(c.db, c.project, {
    keyword: str(fd, 'keyword', 120), language: (opt(fd, 'language') as 'en' | 'ar' | null) ?? undefined, country: opt(fd, 'country'),
    target_url: opt(fd, 'target_url', 500), context: opt(fd, 'context', 1000), source: 'owner',
  }, c.user.email, c.config.lexicon);
  await audit(c.db, c.user.email, c.project, 'create', 'keyword', r.id);
  c.done(r.created ? 'Keyword added (status: proposed). It enters research only after approval; no page is created automatically.' : 'Keyword already exists.');
}

export async function bulkKeywordsAction(fd: FormData) {
  const c = await ctx(fd);
  const lines = str(fd, 'lines', 20000).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 500);
  let created = 0, dup = 0, bad = 0;
  for (const line of lines) {
    const [keyword, language, country] = line.split('|').map((x) => x.trim());
    try {
      const r = await upsertKeyword(c.db, c.project, {
        keyword, language: (language as 'en' | 'ar') || undefined, country: country || opt(fd, 'country'), context: opt(fd, 'context', 1000), source: 'owner',
      }, c.user.email, c.config.lexicon);
      r.created ? created++ : dup++;
    } catch { bad++; }
  }
  await audit(c.db, c.user.email, c.project, 'bulk_create', 'keyword', null, { created, dup, bad });
  c.done(`Bulk import: ${created} added, ${dup} already present, ${bad} invalid.`);
}

export async function keywordStatusAction(fd: FormData) {
  const c = await ctx(fd);
  const status = z.enum(KEYWORD_STATUSES).parse(str(fd, 'status'));
  await setKeywordStatus(c.db, c.project, z.string().uuid().parse(str(fd, 'id')), status, c.user.email, opt(fd, 'reason', 80) ?? 'owner_decision', opt(fd, 'note', 500) ?? undefined);
  c.done(`Keyword moved to ${status}.`);
}

export async function keywordEditAction(fd: FormData) {
  const c = await ctx(fd);
  await updateKeyword(c.db, c.project, z.string().uuid().parse(str(fd, 'id')), {
    target_url: opt(fd, 'target_url', 500) ? z.string().url().parse(str(fd, 'target_url', 500)) : null, next_action: opt(fd, 'next_action', 300),
  }, c.user.email);
  c.done('Keyword updated.');
}

export async function decideIdeaAction(fd: FormData) {
  const c = await ctx(fd);
  const decision = z.enum(IDEA_DECISIONS).parse(str(fd, 'decision'));
  const reason = opt(fd, 'reason', 1000);
  if (decision === 'rejected' && !reason) c.done('Please give a reason when rejecting (it trains future prioritisation).');
  const r = await decideIdea(c.db, c.project, z.string().uuid().parse(str(fd, 'id')), decision, reason, c.user.email, c.config.lexicon);
  c.done(decision === 'approved' ? `Approved. Added to the review backlog${r.actionId ? '' : ' (already present)'}.` : `Idea marked ${decision.replace('_', ' ')}.`);
}

export async function runAnalysisNowAction(fd: FormData) {
  const c = await ctx(fd);
  const r = await requestRun(c.db, c.project, 'analysis', c.user.email);
  if ('error' in r) c.done(r.error === 'duplicate' ? 'An analysis is already queued or running.' : 'Rate limited: one manual analysis per 10 minutes.');
  const token = process.env.GITHUB_DISPATCH_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (token && repo && 'id' in r) {
    const res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/on-demand.yml/dispatches`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      body: JSON.stringify({ ref: 'main' }),
    });
    if (res.ok) {
      await c.db.query("update run_requests set status = 'dispatched' where id = $1", [r.id]);
      c.done('Analysis dispatched to GitHub Actions; results appear here in a few minutes.');
    }
  }
  c.done('Analysis queued; it runs with the next scheduled job (dispatch token not configured).');
}

export async function ownerIdeaAction(fd: FormData) {
  const c = await ctx(fd);
  const url = opt(fd, 'source_url', 500);
  const res = await ingestSignals(c.db, c.project, [{
    connector: 'owner_input', source_name: c.user.email, source_url: url ? z.string().url().parse(url) : null, observed_at: new Date().toISOString(),
    geography: opt(fd, 'country', 2) ? [str(fd, 'country', 2).toUpperCase()] : [], topic: opt(fd, 'topic', 80) ?? 'owner_idea',
    title: str(fd, 'title', 300), summary: opt(fd, 'details', 2000), confidence: 'medium', evidence: { submitted_via: 'dashboard' },
  }]);
  await audit(c.db, c.user.email, c.project, 'submit', 'owner_signal', res.inserted[0] ?? null);
  c.done(res.inserted.length ? 'Idea submitted to the evidence pipeline. It becomes a ranked idea at the next analysis run.' : res.duplicates ? 'Already submitted.' : `Rejected: ${res.rejected.join('; ')}`);
}

export async function addKnowledgeAction(fd: FormData) {
  const c = await ctx(fd);
  await addKnowledge(c.db, c.project, {
    kind: str(fd, 'kind') as never, title: str(fd, 'title', 200), body: str(fd, 'body', 5000), status: str(fd, 'status') as never, confidence: str(fd, 'confidence') as never,
    provenance: { source: opt(fd, 'source', 200) ?? 'owner', url: opt(fd, 'url', 500), observed_at: new Date().toISOString(), method: 'dashboard' },
    expires_at: opt(fd, 'expires_at', 10), supersedes: opt(fd, 'supersedes', 40),
  }, c.user.email);
  c.done('Knowledge saved.');
}

export async function archiveKnowledgeAction(fd: FormData) {
  const c = await ctx(fd);
  await archiveKnowledge(c.db, c.project, z.string().uuid().parse(str(fd, 'id')), c.user.email);
  c.done('Archived.');
}

export async function actionStatusAction(fd: FormData) {
  const c = await ctx(fd);
  const pr = opt(fd, 'pr_url', 500);
  await setActionStatus(c.db, c.project, z.string().uuid().parse(str(fd, 'id')), z.enum(ACTION_STATUSES).parse(str(fd, 'status')), c.user.email, pr ? z.string().url().parse(pr) : null);
  c.done('Action updated.');
}

export async function startExperimentAction(fd: FormData) {
  const c = await ctx(fd);
  const urls = str(fd, 'urls', 5000).split(/\s+/).filter(Boolean).map((u) => z.string().url().parse(u));
  const hypothesis = str(fd, 'hypothesis', 500);
  if (scanConfidential(hypothesis).length) c.done('Hypothesis contains confidential terms; not saved.');
  const [b] = await c.db.query<{ clicks: number; impressions: number; through: unknown }>(
    `select coalesce(sum(clicks), 0)::int clicks, coalesce(sum(impressions), 0)::int impressions, max(date) through from gsc_rows
      where project_id = $1 and date > (select max(date) from gsc_rows where project_id = $1) - 28 and page in (select jsonb_array_elements_text($2::jsonb))`,
    [c.project, JSON.stringify(urls)]);
  const baseline = b.through ? { clicks: b.clicks, impressions: b.impressions, days: 28 } : { clicks: null, impressions: null, days: 28, note: 'no GSC data: baseline unknown' };
  await createExperiment(c.db, c.project, {
    action_id: opt(fd, 'action_id', 40), hypothesis, keyword_cluster: opt(fd, 'cluster', 120), changed_urls: urls, baseline,
    observation_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).parse(str(fd, 'start')), observation_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).parse(str(fd, 'end')),
  }, c.user.email);
  c.done('Experiment started (status: measuring).');
}

export async function recordOutcomeAction(fd: FormData) {
  const c = await ctx(fd);
  const r = await recordExperimentOutcome(c.db, c.project, z.string().uuid().parse(str(fd, 'id')), z.enum(['successful', 'unsuccessful', 'inconclusive']).parse(str(fd, 'outcome')),
    { summary: str(fd, 'summary', 1000), method: 'owner-recorded outcome' }, c.user.email);
  c.done(r.expansionIdeaId ? 'Outcome recorded; lesson saved; an expansion idea was proposed for validation.' : 'Outcome recorded; lesson saved. No scaling proposed.');
}

export async function leadsAction(fd: FormData) {
  const c = await ctx(fd);
  const n = (k: string) => (str(fd, k) === '' ? null : Number(str(fd, k)));
  await upsertLeadAggregate(c.db, c.project, {
    period_start: str(fd, 'period_start'), period_end: str(fd, 'period_end'), qualified_inquiries: n('qualified_inquiries'), orders: n('orders'),
    contribution_profit: n('contribution_profit'), currency: opt(fd, 'currency', 3), attribution_note: opt(fd, 'attribution_note', 500),
  }, c.user.email);
  await c.db.query(
    `insert into connector_status (project_id, connector, enabled, status, message, last_attempt_at, last_success_at, latest_data_date)
     values ($1, 'crm_manual', true, 'ok', 'owner entry', now(), now(), (select max(period_end) from lead_aggregates where project_id = $1))
     on conflict (project_id, connector) do update set status = 'ok', last_success_at = now(), latest_data_date = excluded.latest_data_date`, [c.project]);
  c.done('Weekly aggregate saved (no customer-level data stored).');
}
