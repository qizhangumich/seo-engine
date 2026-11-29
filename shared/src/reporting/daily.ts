import type { Q } from '../db';
import { isoDate, isoTime, j } from '../db';
import type { ProjectConfig } from '../config';
import { computeKpis, type KpiValue } from '../kpi';
import { freshnessOf } from '../freshness';

export interface DailyReport {
  project: string; reportDate: string; runStatus: string; dataThrough: Record<string, string | null>; spendUsd: number;
  changed: string[]; why: string[]; topActions: { title: string; impact: string; effort: string; confidence: string; ref: string }[];
  changes: string[]; leads: string[]; blockers: string[]; approvals: string[]; kpis: KpiValue[]; synthetic: boolean;
}

const fmt = (k: KpiValue) => {
  if (k.value == null) return `${k.def.label}: unknown — ${k.reason}`;
  const v = k.unit === 'ratio' ? `${(k.value * 100).toFixed(1)}%` : k.unit === 'position' ? k.value.toFixed(1) : k.unit === 'usd' ? `$${k.value.toFixed(2)}` : String(k.value);
  const ch = k.change == null ? '' : ` (${k.change >= 0 ? '+' : ''}${(k.change * 100).toFixed(0)}% ${k.window})`;
  return `${k.def.label}: ${v}${ch}${k.state === 'stale' ? ' [STALE]' : ''}`;
};

/** Daily project report in the spec §8 format. Facts, hypotheses and missing data are kept separate. */
export async function buildDailyReport(q: Q, projectId: string, cfg: ProjectConfig, runId: string | null, now = new Date()): Promise<DailyReport> {
  const kpis = await computeKpis(q, projectId, cfg, now);
  const status = await q.query<{ connector: string; enabled: boolean; status: string; message: string | null; last_success_at: unknown; latest_data_date: unknown }>(
    'select * from connector_status where project_id = $1 order by connector', [projectId]);
  const dataThrough: Record<string, string | null> = {};
  const blockers: string[] = [];
  for (const s of status) {
    dataThrough[s.connector] = isoDate(s.latest_data_date);
    const f = freshnessOf({ connector: s.connector, enabled: s.enabled, status: s.status, last_success_at: isoTime(s.last_success_at), latest_data_date: isoDate(s.latest_data_date) }, cfg.thresholds.stale_after_days[s.connector], now);
    if (s.enabled && (s.status === 'missing_credentials' || s.status === 'error')) blockers.push(`${s.connector}: ${s.message ?? s.status}`);
    else if (f.state === 'stale') blockers.push(`${s.connector}: data stale (${f.ageDays} days old)`);
  }
  const run = runId ? (await q.query<{ status: string; steps: { name: string; status: string; message?: string }[] }>('select status, steps from runs where id = $1', [runId]))[0] : null;
  const issues = runId ? await q.query<{ code: string; severity: string; message: string; urls: string[] }>(
    "select code, severity, message, urls from site_issues where run_id = $1 order by case severity when 'blocker' then 0 when 'error' then 1 when 'warning' then 2 else 3 end", [runId]) : [];
  for (const i of issues.filter((x) => x.severity === 'blocker')) blockers.unshift(`site: ${i.message}`);
  const prevRun = await q.query<{ id: string }>("select id from runs where project_id = $1 and kind = 'daily' and status in ('succeeded', 'partial') and id <> coalesce($2::uuid, '00000000-0000-0000-0000-000000000000') order by started_at desc limit 1", [projectId, runId]);
  const prevCodes = new Set(prevRun[0] ? (await q.query<{ code: string }>('select code from site_issues where run_id = $1', [prevRun[0].id])).map((r) => r.code) : []);

  const changed: string[] = [];
  for (const k of kpis.filter((x) => x.value != null && x.change != null && Math.abs(x.change) >= 0.1)) changed.push(fmt(k));
  const newIssues = issues.filter((i) => !prevCodes.has(i.code));
  const resolved = [...prevCodes].filter((c) => !issues.some((i) => i.code === c));
  if (prevRun[0]) {
    if (newIssues.length) changed.push(`New site issues: ${newIssues.map((i) => `${i.code} (${i.severity})`).join(', ')}`);
    if (resolved.length) changed.push(`Resolved site issues: ${resolved.join(', ')}`);
  } else if (runId) changed.push(`First baseline crawl: ${issues.length} issue types (${issues.filter((i) => i.severity === 'blocker').length} blockers).`);
  if (!changed.length) changed.push('No measured change above the 10% noise threshold, or no comparable prior period yet.');

  const why: string[] = [];
  if (issues.some((i) => i.code === 'robots_disallow_all' || i.code === 'noindex')) why.push('Fact: the site is in preview mode (robots.txt disallows all, pages are noindex), so search demand cannot be captured yet; any GSC data would reflect this.');
  if (kpis.every((k) => k.level !== 'primary' || k.value == null)) why.push('Missing data: qualified inquiries and sales are not connected; business impact cannot be assessed yet.');
  const ideas = await q.query<{ title: string; evidence_status: string; confidence: string; effort: string; id: string; score: unknown }>(
    "select id, title, evidence_status, confidence, effort, score from ideas where project_id = $1 and approval_state = 'new' order by score desc nulls last, created_at desc limit 5", [projectId]);
  for (const i of ideas.filter((x) => x.evidence_status === 'hypothesis').slice(0, 2)) why.push(`Hypothesis (unvalidated): ${i.title}`);

  const actions = await q.query<{ id: string; title: string; risk: string; agent: string; status: string; approval_required: boolean; evidence: { severity?: string }[] }>(
    "select id, title, risk, agent, status, approval_required, evidence from actions where project_id = $1 and status in ('proposed', 'approved') order by created_at", [projectId]);
  const sevRank = (a: (typeof actions)[number]) => (a.evidence?.[0]?.severity === 'blocker' ? 0 : a.evidence?.[0]?.severity === 'error' ? 1 : a.risk === 'low' ? 2 : 3);
  const topActions = [...actions].sort((a, b) => sevRank(a) - sevRank(b)).slice(0, 3).map((a) => ({
    title: a.title, impact: sevRank(a) === 0 ? 'high (unblocks organic acquisition)' : sevRank(a) === 1 ? 'medium' : 'low-medium',
    effort: a.risk === 'high' ? 'owner decision' : 'low', confidence: sevRank(a) <= 1 ? 'high (measured)' : 'medium', ref: `action:${a.id}`,
  }));
  if (topActions.length < 3) for (const i of ideas.slice(0, 3 - topActions.length)) topActions.push({ title: i.title, impact: 'unknown until validated', effort: i.effort, confidence: i.confidence, ref: `idea:${i.id}` });

  const leadsKpi = kpis.find((k) => k.level === 'primary')!;
  const ns = kpis.find((k) => k.level === 'north_star')!;
  const [spend] = await q.query<{ usd: unknown }>("select coalesce(sum(cost_usd), 0) as usd from ai_usage where project_id = $1 and at >= $2::date", [projectId, now.toISOString().slice(0, 10)]);
  const pendingApprovals = actions.filter((a) => a.approval_required && a.status === 'proposed').length;
  const [newIdeas] = await q.query<{ n: number }>("select count(*)::int as n from ideas where project_id = $1 and approval_state = 'new'", [projectId]);
  const [synthetic] = await q.query<{ n: number }>("select count(*)::int as n from ideas where project_id = $1 and synthetic and approval_state = 'new'", [projectId]);
  return {
    project: projectId, reportDate: now.toISOString().slice(0, 10), runStatus: run?.status ?? 'n/a', dataThrough, spendUsd: Number(spend.usd ?? 0),
    changed, why, topActions,
    changes: [`Proposed (not deployed): ${actions.filter((a) => a.status === 'proposed').length} backlog items; no website changes are made without a reviewed PR.`],
    leads: [fmt(leadsKpi), fmt(ns)],
    blockers: [...new Set(blockers)],
    approvals: [`${pendingApprovals} backlog items await owner review`, `${newIdeas.n} new ideas in the opportunity inbox${synthetic.n ? ` (${synthetic.n} SYNTHETIC test items)` : ''}`],
    kpis, synthetic: synthetic.n > 0,
  };
}

export function reportMarkdown(r: DailyReport, cfg: ProjectConfig): string {
  const L = (xs: string[]) => xs.map((x) => `- ${x}`).join('\n') || '- none';
  const through = Object.entries(r.dataThrough).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ');
  return [
    `# ${cfg.name} (${r.project}) — ${r.reportDate}`,
    `**Run status:** ${r.runStatus} · **Data through:** ${through || 'no data yet'} · **AI spend today:** $${r.spendUsd.toFixed(2)}`,
    `_Site: ${cfg.site_url} (brand "${cfg.brand_name}" is ${cfg.brand_name_is_final ? 'final' : 'provisional'})_`,
    '', '## 1. What changed? (measured facts)', L(r.changed),
    '', '## 2. Why might it have changed? (evidence and hypotheses)', L(r.why),
    '', '## 3. Top three actions (impact, effort, confidence)', r.topActions.map((a, i) => `${i + 1}. ${a.title} — impact: ${a.impact}; effort: ${a.effort}; confidence: ${a.confidence}`).join('\n') || '- none',
    '', '## 4. Changes proposed or deployed', L(r.changes),
    '', '## 5. Leads and sales', L(r.leads),
    '', '## 6. Blockers and approvals required', L([...r.blockers, ...r.approvals]),
    '', '## KPIs', L(r.kpis.map((k) => `[${k.level}] ${fmt(k)}`)),
    r.synthetic ? '\n> Contains labelled SYNTHETIC test items; they are not live results.' : '',
  ].join('\n');
}

export async function saveReport(q: Q, projectId: string | null, kind: 'daily_project' | 'portfolio', reportDate: string, md: string, data: unknown, runId: string | null, dataThrough: string | null) {
  await q.query(
    `insert into reports (project_id, kind, report_date, data_through, markdown, data, run_id) values ($1,$2,$3,$4,$5,$6::jsonb,$7)
     on conflict (kind, coalesce(project_id, '*'), report_date) do update set markdown = excluded.markdown, data = excluded.data, run_id = excluded.run_id,
       data_through = excluded.data_through, created_at = now()`,
    [projectId, kind, reportDate, dataThrough, md, j(data), runId]);
}
