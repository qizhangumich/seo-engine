import { requireProject, ymd } from '@/lib/server';
import { Notice } from '../../../ui';
import { decideIdeaAction, runAnalysisNowAction, ownerIdeaAction } from '../actions';

export const dynamic = 'force-dynamic';

interface Idea {
  id: string; title: string; keyword_cluster: string | null; keywords: { keyword: string; language: string; country?: string | null }[]; country: string | null; language: string | null;
  intent: string | null; rationale: string; why_now: string | null; counterevidence: string | null; evidence_status: string; evidence: Record<string, unknown>[];
  supply_fit: string; target_url: string | null; proposed_action: string; cheapest_test: string | null; confidence: string; effort: string; score: unknown;
  score_missing: string[]; expires_at: unknown; approval_state: string; generator: string; synthetic: boolean; created_at: unknown; outcome: string | null;
}

export default async function Ideas({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<Record<string, string>> }) {
  const { project } = await params;
  const sp = await searchParams;
  const { db, config, user } = await requireProject(project, 'read');
  const state = sp.state || 'new';
  const ideas = await db.query<Idea>(
    `select * from ideas where project_id = $1 and approval_state = $2 and ($3::text is null or language = $3) and ($4::text is null or country = $4)
      order by score desc nulls last, created_at desc limit 200`, [project, state, sp.language || null, sp.country || null]);
  const feedback = await db.query<{ idea_id: string; decision: string; reason: string | null; actor: string; at: unknown }>(
    'select idea_id, decision, reason, actor, at from idea_feedback where project_id = $1 order by at desc limit 500', [project]);
  const back = `/p/${project}/ideas`;
  const canWrite = user.role !== 'viewer';
  const H = () => <><input type="hidden" name="project" value={project} /><input type="hidden" name="back" value={back} /></>;
  return (
    <>
      <Notice searchParams={sp} />
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0 }}>Opportunity inbox</h1>
        {canWrite && <form action={runAnalysisNowAction}><H /><button>Run analysis now</button></form>}
      </div>
      <form className="filters">
        <select name="state" defaultValue={state}>{['new', 'approved', 'rejected', 'deferred', 'research_requested', 'expired'].map((s) => <option key={s}>{s}</option>)}</select>
        <select name="language" defaultValue={sp.language ?? ''}><option value="">language: all</option>{config.languages.map((l) => <option key={l}>{l}</option>)}</select>
        <select name="country" defaultValue={sp.country ?? ''}><option value="">country: all</option>{config.markets.map((m) => <option key={m}>{m}</option>)}</select>
        <button>Filter</button><span className="small muted">{ideas.length} ideas · ranked by score where all inputs are known; unknown scores listed after</span>
      </form>
      {ideas.length === 0 && <p className="notice">No ideas in this state.</p>}
      {ideas.map((i) => (
        <div key={i.id} className={`card ${i.synthetic ? 'synthetic' : ''}`} style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'baseline' }}>
            <b>{i.title}</b>
            {i.synthetic && <span className="chip warn">SYNTHETIC test item</span>}
            <span className="chip">{i.evidence_status}</span><span className="chip">action: {i.proposed_action.replace('_', ' ')}</span>
            <span className="chip">supply fit: {i.supply_fit}</span><span className="chip">confidence {i.confidence}</span><span className="chip">effort {i.effort}</span>
            <span className="chip">score: {i.score == null ? `unknown (missing ${i.score_missing.join(', ')})` : String(i.score)}</span>
          </div>
          <p style={{ whiteSpace: 'pre-wrap' }}>{i.rationale}</p>
          {i.why_now && <p className="small"><b>Why now:</b> {i.why_now}</p>}
          {i.counterevidence && <p className="small"><b>Counterevidence / no-action option:</b> {i.counterevidence}</p>}
          {i.cheapest_test && <p className="small"><b>Cheapest useful test:</b> {i.cheapest_test}</p>}
          {i.keywords?.length > 0 && <p className="small"><b>Keyword cluster</b> {i.keyword_cluster ?? ''}: {i.keywords.map((k, n) => <span key={n} className="chip" dir={k.language === 'ar' ? 'rtl' : 'ltr'}>{k.keyword}</span>)}</p>}
          <details className="small"><summary>Evidence ({i.evidence.length}) · {i.generator} · created {ymd(i.created_at)} · expires {ymd(i.expires_at)}</summary><pre className="report">{JSON.stringify(i.evidence, null, 2)}</pre></details>
          {feedback.filter((f) => f.idea_id === i.id).map((f, n) => <p key={n} className="small muted">{ymd(f.at)} {f.actor}: {f.decision}{f.reason ? ` — ${f.reason}` : ''}</p>)}
          {canWrite && (i.approval_state === 'new' || i.approval_state === 'deferred') && (
            <form action={decideIdeaAction} className="inline"><H /><input type="hidden" name="id" value={i.id} />
              <input name="reason" placeholder="Reason / feedback (required to reject)" style={{ width: 320 }} maxLength={1000} />
              <button name="decision" value="approved" className="primary">Approve</button>
              <button name="decision" value="research_requested">Request research</button>
              <button name="decision" value="deferred">Defer</button>
              <button name="decision" value="rejected">Reject</button>
            </form>
          )}
        </div>
      ))}
      {canWrite && (
        <>
          <h2>Submit an idea, question or source</h2>
          <form action={ownerIdeaAction} className="stack"><H />
            <input name="title" placeholder="Idea in one line (e.g. Ramadan gifting guide for Franck Muller in KSA)" required minLength={3} maxLength={300} />
            <textarea name="details" placeholder="Context, customer question, what you know" />
            <div className="filters">
              <select name="country"><option value="">country: any</option>{config.markets.map((m) => <option key={m}>{m}</option>)}</select>
              <input name="source_url" placeholder="Source URL (optional)" style={{ width: 320 }} />
            </div>
            <button className="primary">Submit to evidence pipeline</button>
          </form>
        </>
      )}
    </>
  );
}
