import Link from 'next/link';
import { computeKpis, freshnessOf, isoDate, isoTime, type KpiValue } from '@seo/shared';
import type { DailyReport } from '@seo/shared/reporting/daily';
import { requireProject, fmtChange, ymd, ts } from '@/lib/server';
import { Notice } from '../../ui';
import { runAnalysisNowAction } from './actions';

export const dynamic = 'force-dynamic';

function KpiCard({ k }: { k: KpiValue }) {
  const v = k.value == null ? null : k.unit === 'ratio' ? `${(k.value * 100).toFixed(1)}%` : k.unit === 'position' ? k.value.toFixed(1) : k.unit === 'usd' ? `$${k.value.toFixed(2)}` : k.value.toLocaleString();
  return (
    <div className={`card ${v == null ? 'unknown' : ''}`} title={`${k.def.formula} · source: ${k.def.source} · owner: ${k.def.responsible_agent}`}>
      <div className="label">{k.level.replace('_', ' ')} · {k.def.label}</div>
      <div className="value">{v ?? 'unknown'}</div>
      <div className="small muted">
        {v == null ? k.reason : <>{fmtChange(k.change)} {k.window} · through {k.dataThrough ?? '—'} {k.state === 'stale' && <b className="s-stale">STALE</b>}</>}
      </div>
      <div className="small muted">target: {k.def.target ?? 'not set (owner)'} · baseline: {k.def.baseline ?? 'not set'}</div>
    </div>
  );
}

export default async function Overview({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<Record<string, string>> }) {
  const { project } = await params;
  const sp = await searchParams;
  const { db, config } = await requireProject(project, 'read');
  const kpis = await computeKpis(db, project, config);
  const [rep] = await db.query<{ data: DailyReport; markdown: string; report_date: unknown }>("select data, markdown, report_date from reports where project_id = $1 and kind = 'daily_project' order by report_date desc limit 1", [project]);
  const status = await db.query<{ connector: string; enabled: boolean; status: string; last_success_at: unknown; latest_data_date: unknown }>('select * from connector_status where project_id = $1 order by connector', [project]);
  const [learned] = await db.query<{ title: string; created_at: unknown; synthetic: boolean }>("select title, created_at, synthetic from knowledge where project_id = $1 and kind in ('experiment_result', 'lesson') and status = 'verified' order by created_at desc limit 1", [project]);
  const r = rep?.data;
  const top = kpis.filter((k) => k.level === 'north_star' || k.level === 'primary' || k.level === 'leading');
  const drill = kpis.filter((k) => k.level === 'diagnostic' || k.level === 'guardrail');
  return (
    <>
      <Notice searchParams={sp} />
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0 }}>What matters commercially</h1>
        <form action={runAnalysisNowAction}><input type="hidden" name="project" value={project} /><input type="hidden" name="back" value={`/p/${project}`} /><button type="submit">Run analysis now</button></form>
        <span className="small muted">Latest report {ymd(rep?.report_date)} · run {r?.runStatus ?? '—'}</span>
      </div>
      <div className="grid" style={{ marginTop: 12 }}>{top.map((k) => <KpiCard key={k.def.id} k={k} />)}</div>
      {r ? (
        <div className="cols">
          <div>
            <h2>What changed</h2><ul>{r.changed.map((x, i) => <li key={i}>{x}</li>)}</ul>
            <h2>Why it may have changed</h2><ul>{r.why.map((x, i) => <li key={i}>{x}</li>)}</ul>
            <h2>What we learned</h2>
            <p>{learned ? <>{learned.title} <span className="muted small">({ymd(learned.created_at)}{learned.synthetic ? ', SYNTHETIC' : ''})</span></> : <span className="muted">No measured experiment results yet.</span>}</p>
          </div>
          <div>
            <h2>What we should do next</h2>
            <ol>{r.topActions.map((a, i) => <li key={i}><b>{a.title}</b><br /><span className="small muted">impact {a.impact} · effort {a.effort} · confidence {a.confidence}</span></li>)}</ol>
            <h2>Blockers & approvals</h2><ul>{[...r.blockers, ...r.approvals].map((x, i) => <li key={i}>{x}</li>)}</ul>
            <p className="small"><Link href={`/p/${project}/ideas`}>Opportunity inbox →</Link> · <Link href={`/p/${project}/actions`}>Backlog →</Link></p>
          </div>
        </div>
      ) : <p className="notice">No report yet. The first scheduled or manual run will create one.</p>}
      <h2>Data freshness & confidence</h2>
      <table><thead><tr><th>Source</th><th>State</th><th>Data through</th><th>Last success</th></tr></thead><tbody>
        {status.map((s) => {
          const f = freshnessOf({ connector: s.connector, enabled: s.enabled, status: s.status, last_success_at: isoTime(s.last_success_at), latest_data_date: isoDate(s.latest_data_date) }, config.thresholds.stale_after_days[s.connector]);
          return <tr key={s.connector}><td>{s.connector}</td><td className={`s-${f.state}`}>{f.state}{f.ageDays != null ? ` (${f.ageDays}d)` : ''}</td><td>{ymd(s.latest_data_date)}</td><td>{ts(s.last_success_at)}</td></tr>;
        })}
      </tbody></table>
      <h2>Diagnostics & guardrails</h2>
      <div className="grid">{drill.map((k) => <KpiCard key={k.def.id} k={k} />)}</div>
      <p className="small muted">GSC average position is not a live rank tracker; GSC data lags 2-3 days and suppresses some queries. Missing metrics are shown as unknown, never zero. A WhatsApp click is never counted as a sale.</p>
      <p className="small muted">Qualified inquiry definition: {config.qualified_inquiry_definition}</p>
      {rep && (<details><summary>Full daily report</summary><pre className="report">{rep.markdown}</pre></details>)}
    </>
  );
}
