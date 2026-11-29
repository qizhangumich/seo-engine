import { ACTION_STATUSES } from '@seo/shared';
import { requireProject, ymd } from '@/lib/server';
import { Notice } from '../../../ui';
import { actionStatusAction, startExperimentAction, recordOutcomeAction } from '../actions';

export const dynamic = 'force-dynamic';
const COLUMNS = ['proposed', 'approved', 'in_progress', 'deployed', 'measuring', 'successful', 'unsuccessful', 'inconclusive', 'rolled_back'] as const;

export default async function ActionBoard({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<Record<string, string>> }) {
  const { project } = await params;
  const sp = await searchParams;
  const { db, user } = await requireProject(project, 'read');
  const actions = await db.query<{ id: string; agent: string; title: string; status: string; risk: string; approval_required: boolean; hypothesis: string | null; action: string; expected_outcome: string | null; validation: string | null; rollback: string | null; evidence: unknown[]; pr_url: string | null; created_at: unknown; cost: { usd?: number } }>(
    "select * from actions where project_id = $1 and status not in ('rejected', 'cancelled') order by created_at", [project]);
  const experiments = await db.query<{ id: string; hypothesis: string; status: string; outcome: string | null; changed_urls: string[]; baseline: unknown; result: unknown; observation_start: unknown; observation_end: unknown; synthetic: boolean }>(
    'select * from experiments where project_id = $1 order by created_at desc limit 50', [project]);
  const back = `/p/${project}/actions`;
  const canWrite = user.role !== 'viewer';
  const H = () => <><input type="hidden" name="project" value={project} /><input type="hidden" name="back" value={back} /></>;
  return (
    <>
      <Notice searchParams={sp} />
      <h1>Experiment & action board</h1>
      <p className="small muted">Task contract per item: evidence, hypothesis, action, expected outcome, risk, approval, validation, rollback. Website changes ship only through reviewed pull requests.</p>
      {COLUMNS.map((col) => {
        const items = actions.filter((a) => a.status === col);
        if (!items.length) return null;
        return (
          <section key={col}>
            <h2>{col.replace('_', ' ')} ({items.length})</h2>
            {items.map((a) => (
              <details key={a.id} className="card" style={{ marginBottom: 8 }}>
                <summary><b>{a.title}</b> <span className="chip">{a.agent}</span><span className={`chip ${a.risk === 'high' ? 'bad' : a.risk === 'medium' ? 'warn' : ''}`}>risk {a.risk}</span>{a.approval_required && <span className="chip">approval required</span>}{a.pr_url && <a href={a.pr_url}>PR</a>}</summary>
                <p><b>Action:</b> {a.action}</p>
                {a.hypothesis && <p className="small"><b>Hypothesis:</b> {a.hypothesis}</p>}
                {a.expected_outcome && <p className="small"><b>Expected (forecast, not a result):</b> {a.expected_outcome}</p>}
                <p className="small"><b>Validation:</b> {a.validation ?? '—'} · <b>Rollback:</b> {a.rollback ?? '—'} · <b>Cost:</b> ${a.cost?.usd ?? 0}</p>
                <pre className="report small">{JSON.stringify(a.evidence, null, 2)}</pre>
                {canWrite && (
                  <div className="filters">
                    <form action={actionStatusAction} className="inline"><H /><input type="hidden" name="id" value={a.id} />
                      <select name="status" defaultValue={a.status}>{ACTION_STATUSES.map((s) => <option key={s}>{s}</option>)}</select>
                      <input name="pr_url" placeholder="PR URL" defaultValue={a.pr_url ?? ''} /><button>Update</button></form>
                    {(a.status === 'deployed' || a.status === 'approved') && (
                      <form action={startExperimentAction} className="inline"><H /><input type="hidden" name="action_id" value={a.id} />
                        <input name="hypothesis" defaultValue={a.hypothesis ?? a.title} style={{ width: 260 }} required />
                        <input name="urls" placeholder="changed URLs (space-separated)" required style={{ width: 220 }} />
                        <input name="cluster" placeholder="keyword cluster" />
                        <input name="start" type="date" required /><input name="end" type="date" required />
                        <button>Start experiment</button></form>
                    )}
                  </div>
                )}
              </details>
            ))}
          </section>
        );
      })}
      <h2>Experiment log</h2>
      <table><thead><tr><th>Hypothesis</th><th>Window</th><th>Changed URLs</th><th>Baseline</th><th>Status / outcome (actual)</th><th></th></tr></thead><tbody>
        {experiments.map((e) => (
          <tr key={e.id} className={e.synthetic ? 'synthetic' : ''}>
            <td>{e.hypothesis}{e.synthetic && <span className="chip warn">SYNTHETIC</span>}</td><td>{ymd(e.observation_start)} → {ymd(e.observation_end)}</td>
            <td className="small">{e.changed_urls.join(' ')}</td><td className="small">{JSON.stringify(e.baseline)}</td>
            <td>{e.status}{e.outcome ? ` · ${e.outcome}` : ''}<div className="small muted">{e.result ? JSON.stringify(e.result) : ''}</div></td>
            <td>{canWrite && e.status === 'measuring' && (
              <form action={recordOutcomeAction} className="inline"><H /><input type="hidden" name="id" value={e.id} />
                <select name="outcome"><option>inconclusive</option><option>successful</option><option>unsuccessful</option></select>
                <input name="summary" placeholder="measured summary" required /><button>Record</button></form>
            )}</td>
          </tr>
        ))}
        {!experiments.length && <tr><td colSpan={6} className="muted">No experiments yet.</td></tr>}
      </tbody></table>
    </>
  );
}
