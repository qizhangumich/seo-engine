import Link from 'next/link';
import { accessibleProjects } from '@seo/shared';
import type { DailyReport } from '@seo/shared/reporting/daily';
import { db, requireUser, ymd, ts } from '@/lib/server';
import { TopBar } from './ui';

export const dynamic = 'force-dynamic';

export default async function Portfolio() {
  const user = await requireUser();
  const d = await db();
  const projects = await accessibleProjects(d, user);
  const rows = await Promise.all(projects.map(async (p) => {
    const [rep] = await d.query<{ data: DailyReport; report_date: unknown }>("select data, report_date from reports where project_id = $1 and kind = 'daily_project' order by report_date desc limit 1", [p.id]);
    const [run] = await d.query<{ status: string; started_at: unknown; kind: string }>('select status, started_at, kind from runs where project_id = $1 order by started_at desc limit 1', [p.id]);
    return { p, rep, run };
  }));
  const [portfolio] = user.role === 'owner' ? await d.query<{ markdown: string; report_date: unknown }>("select markdown, report_date from reports where kind = 'portfolio' order by report_date desc limit 1") : [];
  return (
    <>
      <TopBar user={user} />
      <main>
        <h1>Portfolio</h1>
        <p className="muted small">Each project is measured against its own baseline; raw traffic is not compared across B2B and B2C projects.</p>
        <div className="grid">
          {rows.map(({ p, rep, run }) => {
            const primary = rep?.data.kpis.find((k) => k.level === 'primary');
            return (
              <div className="card" key={p.id}>
                <div className="label">{p.id} · {p.status}</div>
                <div style={{ fontWeight: 600, fontSize: 16 }}>{p.status === 'disabled' ? p.name : <Link href={`/p/${p.id}`}>{p.name}</Link>}</div>
                {p.status === 'disabled' ? <p className="muted small">Reserved. Activation needs owner approval after Project 01 is stable.</p> : (
                  <>
                    <p className="small">Last run: <span className={`s-${run?.status}`}>{run?.status ?? 'never'}</span> {run ? `(${run.kind}, ${ts(run.started_at)})` : ''}</p>
                    <p className="small">Primary KPI: {primary?.value ?? <span className="muted">unknown</span>} <span className="muted">{primary?.def.label}</span></p>
                    <p className="small">Report: {ymd(rep?.report_date)} · Blockers: {rep?.data.blockers.length ?? '—'}</p>
                    {rep?.data.topActions[0] && <p className="small">Next: {rep.data.topActions[0].title}</p>}
                  </>
                )}
              </div>
            );
          })}
        </div>
        {portfolio && (<><h2>Portfolio brain summary ({ymd(portfolio.report_date)})</h2><pre className="report">{portfolio.markdown}</pre></>)}
      </main>
    </>
  );
}
