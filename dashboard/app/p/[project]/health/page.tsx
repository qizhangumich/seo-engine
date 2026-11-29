import { budgetStatus, freshnessOf, isoDate, isoTime } from '@seo/shared';
import { requireProject, ymd, ts } from '@/lib/server';
import { Notice } from '../../../ui';
import { runAnalysisNowAction } from '../actions';

export const dynamic = 'force-dynamic';

export default async function Health({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<Record<string, string>> }) {
  const { project } = await params;
  const sp = await searchParams;
  const { db, config, user } = await requireProject(project, 'read');
  const connectors = await db.query<{ id: string; metadata: { kind: string; description: string; auth: { type: string; env: string[] }; rate_limit: string; licensing: string; cost_estimate: string; freshness: string; cadence: string }; status: string | null; enabled: boolean | null; message: string | null; last_attempt_at: unknown; last_success_at: unknown; latest_data_date: unknown }>(
    `select c.id, c.metadata, s.status, s.enabled, s.message, s.last_attempt_at, s.last_success_at, s.latest_data_date
       from connectors c left join connector_status s on s.connector = c.id and s.project_id = $1 order by c.id`, [project]);
  const runs = await db.query<{ id: string; kind: string; run_key: string; trigger: string; status: string; steps: { name: string; status: string; message?: string; ms: number }[]; error: string | null; started_at: unknown; finished_at: unknown }>(
    'select * from runs where project_id = $1 order by started_at desc limit 15', [project]);
  const requests = await db.query<{ kind: string; status: string; requested_by: string; requested_at: unknown; note: string | null }>('select * from run_requests where project_id = $1 order by requested_at desc limit 10', [project]);
  const usage = await db.query<{ task: string; model: string; calls: number; cached: number; usd: unknown; tokens: number }>(
    `select task, model, count(*)::int calls, count(*) filter (where cache_hit)::int cached, sum(cost_usd) usd, sum(input_tokens + output_tokens)::int tokens
       from ai_usage where project_id = $1 and at >= date_trunc('month', now()) group by task, model order by 5 desc`, [project]);
  const budget = await budgetStatus(db, project, config, { ANTHROPIC_API_KEY: 'n/a' }, Infinity);
  const auditRows = user.role === 'owner' ? await db.query<{ at: unknown; actor: string; action: string; entity: string; entity_id: string | null }>('select at, actor, action, entity, entity_id from audit_log where project_id = $1 order by at desc limit 30', [project]) : [];
  const lastOk = runs.find((r) => r.status === 'succeeded' || r.status === 'partial');
  return (
    <>
      <Notice searchParams={sp} />
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0 }}>System health</h1>
        {user.role !== 'viewer' && <form action={runAnalysisNowAction}><input type="hidden" name="project" value={project} /><input type="hidden" name="back" value={`/p/${project}/health`} /><button>Manual refresh (rate-limited)</button></form>}
      </div>
      <div className="grid" style={{ marginTop: 12 }}>
        <div className="card"><div className="label">Last successful run</div><div className="value" style={{ fontSize: 16 }}>{lastOk ? ts(lastOk.finished_at) : 'never'}</div><div className="small muted">{lastOk?.kind} · {lastOk?.trigger}</div></div>
        <div className="card"><div className="label">Failures (last 15 runs)</div><div className="value">{runs.filter((r) => r.status === 'failed' || r.status === 'partial').length}</div></div>
        <div className="card"><div className="label">Queued manual work</div><div className="value">{requests.filter((r) => ['queued', 'dispatched', 'running'].includes(r.status)).length}</div></div>
        <div className="card"><div className="label">AI budget</div><div className="value" style={{ fontSize: 16 }}>${budget.dailySpent.toFixed(2)} / ${budget.dailyCap} today · ${budget.monthlySpent.toFixed(2)} / ${budget.monthlyCap} month</div><div className="small muted">{config.ai.enabled ? config.ai.model : 'AI disabled'}{budget.reason && budget.reason !== 'ANTHROPIC_API_KEY not configured' ? ` · ${budget.reason}` : ''}</div></div>
      </div>
      <h2>Connector registry</h2>
      <table><thead><tr><th>Connector</th><th>Kind / cadence</th><th>Status</th><th>Freshness</th><th>Auth</th><th>Limits · licence · cost</th></tr></thead><tbody>
        {connectors.map((c) => {
          const f = freshnessOf({ connector: c.id, enabled: Boolean(c.enabled), status: c.status ?? 'never_run', last_success_at: isoTime(c.last_success_at), latest_data_date: isoDate(c.latest_data_date) }, config.thresholds.stale_after_days[c.id]);
          return (
            <tr key={c.id}><td><b>{c.id}</b><div className="small muted">{c.metadata.description}</div></td><td>{c.metadata.kind} · {c.metadata.cadence}</td>
              <td className={`s-${c.status}`}>{c.status ?? 'not run'}<div className="small muted">{c.message}</div></td>
              <td className={`s-${f.state}`}>{f.state}<div className="small muted">data {ymd(c.latest_data_date)} · ok {ts(c.last_success_at)}</div></td>
              <td className="small">{c.metadata.auth.type}<br />{c.metadata.auth.env.join(', ')}</td>
              <td className="small">{c.metadata.rate_limit}<br />{c.metadata.licensing} · {c.metadata.cost_estimate}</td></tr>
          );
        })}
      </tbody></table>
      <h2>Recent runs</h2>
      <table><thead><tr><th>Started</th><th>Kind</th><th>Trigger</th><th>Status</th><th>Steps</th></tr></thead><tbody>
        {runs.map((r) => (
          <tr key={r.id}><td className="small">{ts(r.started_at)}</td><td>{r.kind}<div className="small muted">{r.run_key}</div></td><td>{r.trigger}</td><td className={`s-${r.status}`}>{r.status}{r.error && <div className="small">{r.error}</div>}</td>
            <td className="small">{r.steps.map((s, i) => <div key={i}><span className={`s-${s.status === 'ok' ? 'ok' : s.status === 'failed' ? 'failed' : 'stale'}`}>{s.status}</span> {s.name}{s.message ? ` — ${s.message}` : ''}</div>)}</td></tr>
        ))}
      </tbody></table>
      <div className="cols">
        <div><h2>Manual requests</h2><table><tbody>{requests.map((r, i) => <tr key={i}><td>{ts(r.requested_at)}</td><td>{r.kind}</td><td className={`s-${r.status}`}>{r.status}</td><td className="small">{r.requested_by} {r.note}</td></tr>)}</tbody></table></div>
        <div><h2>AI usage this month</h2><table><thead><tr><th>Task</th><th>Model</th><th>Calls (cached)</th><th>Tokens</th><th>USD</th></tr></thead><tbody>
          {usage.map((u, i) => <tr key={i}><td>{u.task}</td><td>{u.model}</td><td className="num">{u.calls} ({u.cached})</td><td className="num">{u.tokens}</td><td className="num">${Number(u.usd ?? 0).toFixed(2)}</td></tr>)}
          {!usage.length && <tr><td colSpan={5} className="muted">No AI calls (deterministic mode).</td></tr>}</tbody></table></div>
      </div>
      {auditRows.length > 0 && (<><h2>Audit history</h2><table><tbody>{auditRows.map((a, i) => <tr key={i}><td className="small">{ts(a.at)}</td><td>{a.actor}</td><td>{a.action}</td><td>{a.entity} {a.entity_id?.slice(0, 8)}</td></tr>)}</tbody></table></>)}
    </>
  );
}
