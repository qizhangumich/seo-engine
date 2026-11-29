import { type Db, isoDate, saveReport, loadGlobalConfig, repoRoot } from '@seo/shared';
import type { DailyReport } from '@seo/shared/reporting/daily';

/**
 * Master SEO Brain (spec §4). Coordinates, does not decide: it reads each project's normalized report,
 * flags failures/staleness, and lists approvals. Projects are compared against their OWN baselines.
 * Cross-project learning uses only sanitized, verified, non-synthetic lesson titles — never records.
 */
export async function runPortfolio(db: Db, now = new Date(), root = repoRoot()) {
  const global = loadGlobalConfig(root);
  const lines: string[] = [`# Portfolio summary — ${now.toISOString().slice(0, 10)}`, ''];
  const data: Record<string, unknown> = {};
  for (const p of global.projects) {
    if (!p.enabled) { lines.push(`- **${p.id}**: disabled (reserved; owner approval required to activate)`); continue; }
    const [rep] = await db.query<{ data: DailyReport; report_date: unknown; data_through: unknown }>(
      "select data, report_date, data_through from reports where project_id = $1 and kind = 'daily_project' order by report_date desc limit 1", [p.id]);
    const [run] = await db.query<{ status: string; started_at: unknown }>("select status, started_at from runs where project_id = $1 order by started_at desc limit 1", [p.id]);
    if (!rep) { lines.push(`- **${p.id}**: no report yet (last run: ${run?.status ?? 'never'})`); continue; }
    const r = rep.data;
    const primary = r.kpis.find((k) => k.level === 'primary');
    lines.push(`## ${p.id}`, `- Run: ${r.runStatus}; report ${isoDate(rep.report_date)}; latest data ${isoDate(rep.data_through) ?? 'none'}`,
      `- Primary KPI: ${primary?.value ?? 'unknown'}${primary?.value == null ? ` (${primary?.reason})` : ''}`,
      `- Top action: ${r.topActions[0]?.title ?? 'none'}`, `- Blockers: ${r.blockers.length ? r.blockers.slice(0, 4).join(' | ') : 'none'}`, `- Approvals: ${r.approvals.join('; ')}`,
      `- AI spend today: $${r.spendUsd.toFixed(2)}`, '');
    data[p.id] = { runStatus: r.runStatus, blockers: r.blockers, topActions: r.topActions, primary: primary?.value ?? null };
  }
  const lessons = await db.query<{ project_id: string; title: string }>(
    "select project_id, title from knowledge where kind in ('lesson', 'experiment_result') and status = 'verified' and not synthetic order by created_at desc limit 10");
  lines.push('## Reusable lessons (sanitized titles only)', lessons.length ? lessons.map((l) => `- [${l.project_id}] ${l.title}`).join('\n') : '- none yet');
  const md = lines.join('\n');
  await saveReport(db, null, 'portfolio', now.toISOString().slice(0, 10), md, data, null, null);
  return md;
}
