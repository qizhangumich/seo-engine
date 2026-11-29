import { requireProject, ymd } from '@/lib/server';
import { Notice } from '../../../ui';
import { addKnowledgeAction, archiveKnowledgeAction } from '../actions';

export const dynamic = 'force-dynamic';
const KINDS = ['product_fact', 'customer_question', 'market_observation', 'event', 'experiment_result', 'owner_note', 'lesson', 'competitor_observation'];

export default async function Knowledge({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<Record<string, string>> }) {
  const { project } = await params;
  const sp = await searchParams;
  const { db, user } = await requireProject(project, 'read');
  const rows = await db.query<{ id: string; kind: string; title: string; body: string; status: string; provenance: { source: string; url?: string | null; observed_at: string; method?: string }; confidence: string; expires_at: unknown; synthetic: boolean; created_by: string; created_at: unknown }>(
    `select * from knowledge where project_id = $1 and ($2::text is null or kind = $2) and ($3::text is null or status = $3) and (status <> 'archived' or $3 = 'archived')
      order by created_at desc limit 300`, [project, sp.kind || null, sp.status || null]);
  const back = `/p/${project}/knowledge`;
  const canWrite = user.role !== 'viewer';
  const H = () => <><input type="hidden" name="project" value={project} /><input type="hidden" name="back" value={back} /></>;
  return (
    <>
      <Notice searchParams={sp} />
      <h1>Knowledge base</h1>
      <p className="small muted">Verified facts carry provenance; hypotheses stay labelled as hypotheses. Corrections supersede old entries and keep history.</p>
      <form className="filters">
        <select name="kind" defaultValue={sp.kind ?? ''}><option value="">kind: all</option>{KINDS.map((k) => <option key={k}>{k}</option>)}</select>
        <select name="status" defaultValue={sp.status ?? ''}><option value="">status: active</option>{['verified', 'hypothesis', 'corrected', 'archived'].map((k) => <option key={k}>{k}</option>)}</select>
        <button>Filter</button>
      </form>
      <table><thead><tr><th>Kind</th><th>Title / body</th><th>Status</th><th>Provenance</th><th>Confidence</th><th>Expires</th><th></th></tr></thead><tbody>
        {rows.map((k) => (
          <tr key={k.id} className={k.synthetic ? 'synthetic' : ''}>
            <td>{k.kind}</td>
            <td><b>{k.title}</b>{k.synthetic && <span className="chip warn">SYNTHETIC</span>}<div className="small" style={{ whiteSpace: 'pre-wrap' }}>{k.body}</div></td>
            <td><span className={`chip ${k.status === 'verified' ? 'ok' : ''}`}>{k.status}</span></td>
            <td className="small">{k.provenance.source}{k.provenance.url && <> · <a href={k.provenance.url} rel="noreferrer">source</a></>}<br />{ymd(k.provenance.observed_at)} · {k.created_by}</td>
            <td>{k.confidence}</td><td>{ymd(k.expires_at)}</td>
            <td>{canWrite && k.status !== 'archived' && <form action={archiveKnowledgeAction}><H /><input type="hidden" name="id" value={k.id} /><button>Archive</button></form>}
              <div className="small muted">id {k.id.slice(0, 8)}</div></td>
          </tr>
        ))}
        {!rows.length && <tr><td colSpan={7} className="muted">Nothing recorded yet.</td></tr>}
      </tbody></table>
      {canWrite && (
        <>
          <h2>Add or correct an entry</h2>
          <form action={addKnowledgeAction} className="stack"><H />
            <div className="filters">
              <select name="kind" required>{KINDS.filter((k) => k !== 'experiment_result').map((k) => <option key={k}>{k}</option>)}</select>
              <select name="status"><option>hypothesis</option><option>verified</option></select>
              <select name="confidence"><option>low</option><option>medium</option><option>high</option></select>
              <input name="expires_at" type="date" title="expiry (optional)" />
            </div>
            <input name="title" placeholder="Title" required minLength={3} maxLength={200} />
            <textarea name="body" placeholder="Fact, question or observation" required />
            <div className="filters"><input name="source" placeholder="Source (owner, supplier doc, brand site…)" /><input name="url" placeholder="Source URL" style={{ width: 300 }} /><input name="supersedes" placeholder="Corrects entry id (full uuid, optional)" style={{ width: 300 }} /></div>
            <span className="small muted">Never enter supplier costs, customer details or credentials here.</span>
            <button className="primary">Save</button>
          </form>
        </>
      )}
    </>
  );
}
