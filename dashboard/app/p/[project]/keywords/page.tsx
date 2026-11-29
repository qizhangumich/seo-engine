import { KEYWORD_STATUSES, pctChange } from '@seo/shared';
import { requireProject, fmtNum, fmtPct, fmtChange } from '@/lib/server';
import { loadKeywords } from '@/lib/keywords';
import { Notice } from '../../../ui';
import { addKeywordAction, bulkKeywordsAction, keywordStatusAction, keywordEditAction } from '../actions';

export const dynamic = 'force-dynamic';
const SOURCES = ['gsc_observed', 'owner', 'ai_candidate', 'agent_rule', 'import'];
const INTENTS = ['transactional', 'commercial', 'informational', 'navigational', 'unknown'];

export default async function Keywords({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<Record<string, string>> }) {
  const { project } = await params;
  const sp = await searchParams;
  const { db, config, user } = await requireProject(project, 'read');
  const { rows, through } = await loadKeywords(db, project, sp, config.thresholds.striking_distance, config.thresholds.min_impressions_for_ctr_test);
  const back = `/p/${project}/keywords`;
  const qs = new URLSearchParams(Object.entries(sp).filter(([k, v]) => v && k !== 'm')).toString();
  const canWrite = user.role !== 'viewer';
  const H = ({ p }: { p: string }) => <><input type="hidden" name="project" value={project} /><input type="hidden" name="back" value={back} /></>;
  const sel = (name: string, opts: string[], label: string) => (
    <select name={name} defaultValue={sp[name] ?? ''}><option value="">{label}: all</option>{opts.map((o) => <option key={o} value={o}>{o}</option>)}</select>
  );
  return (
    <>
      <Notice searchParams={sp} />
      <h1>Market & keyword map</h1>
      <p className="small muted">
        {through ? `Search Console data through ${through}; windows end on that date.` : 'No Search Console data connected: all metrics are unknown (not zero).'} Observed GSC queries, owner seeds and agent/AI candidates are labelled by source. Candidates are hypotheses until measured.
      </p>
      <form className="filters">
        <input name="q" placeholder="Search keyword" defaultValue={sp.q ?? ''} />
        {sel('language', config.languages, 'Language')}{sel('country', config.markets, 'Country')}{sel('intent', INTENTS, 'Intent')}
        {sel('status', [...KEYWORD_STATUSES], 'Status')}{sel('source', SOURCES, 'Source')}{sel('device', ['mobile', 'desktop', 'tablet'], 'Device')}
        <select name="sort" defaultValue={sp.sort ?? ''}><option value="">Sort: recent</option><option value="impressions">impressions</option><option value="clicks">clicks</option><option value="position">best position</option><option value="change">28d change</option></select>
        <button type="submit">Apply</button>
        <a href={`${back}/export${qs ? `?${qs}` : ''}`}>Export CSV</a>
        <span className="muted small">{rows.length} keywords</span>
      </form>
      <table>
        <thead><tr><th>Keyword</th><th>Lang/Country</th><th>Intent · cluster</th><th>Target URL</th><th>Source</th><th>Status</th>
          <th>Impr 28d</th><th>Clicks 28d</th><th>CTR</th><th>Avg pos</th><th>Δ7d clicks</th><th>Δ28d clicks</th><th>Opportunity</th><th>Next action</th></tr></thead>
        <tbody>
          {rows.map((r) => {
            const d = r.m?.d28;
            const cell = (v: string, n = true) => <td className={`${n ? 'num' : ''} ${v === 'unknown' ? 'unk' : ''}`}>{v}</td>;
            return (
              <tr key={r.id}>
                <td dir={r.language === 'ar' ? 'rtl' : 'ltr'}>{r.keyword}{r.context && <div className="small muted">{r.context}</div>}</td>
                <td>{r.language}/{r.country ?? 'GCC'}</td>
                <td>{r.intent}<div className="small muted">{r.cluster}</div></td>
                <td className="small">{canWrite ? (
                  <form action={keywordEditAction} className="inline"><H p="" /><input type="hidden" name="id" value={r.id} />
                    <input name="target_url" defaultValue={r.target_url ?? ''} placeholder="https://…" style={{ width: 180 }} /><button>Save</button></form>
                ) : r.target_url ?? '—'}</td>
                <td><span className="chip">{r.source}</span></td>
                <td>{canWrite ? (
                  <form action={keywordStatusAction} className="inline"><H p="" /><input type="hidden" name="id" value={r.id} />
                    <select name="status" defaultValue={r.status}>{KEYWORD_STATUSES.map((s) => <option key={s}>{s}</option>)}</select>
                    <input name="reason" placeholder="reason" style={{ width: 90 }} /><button>Set</button></form>
                ) : r.status}</td>
                {cell(r.m ? fmtNum(d?.impressions ?? 0) : 'unknown')}
                {cell(r.m ? fmtNum(d?.clicks ?? 0) : 'unknown')}
                {cell(r.m ? fmtPct(d?.ctr) : 'unknown')}
                {cell(r.m ? (d?.position != null ? d.position.toFixed(1) : '—') : 'unknown')}
                {cell(r.m ? fmtChange(pctChange(r.m.d7?.clicks, r.m.prev7?.clicks)) : 'unknown')}
                {cell(r.m ? fmtChange(pctChange(d?.clicks, r.m.prev28?.clicks)) : 'unknown')}
                <td className="small">{r.opportunity ?? (r.m ? '—' : <span className="muted">unknown</span>)}</td>
                <td className="small">{r.next_action ?? '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {canWrite && (
        <div className="cols">
          <div>
            <h2>Add a keyword</h2>
            <form action={addKeywordAction} className="stack"><H p="" />
              <input name="keyword" placeholder="e.g. Franck Muller Vanguard Riyadh / سعر فرانك مولر" required maxLength={120} />
              <div className="filters">
                <select name="language"><option value="">language: auto</option>{config.languages.map((l) => <option key={l}>{l}</option>)}</select>
                <select name="country"><option value="">country: all GCC / auto</option>{config.markets.map((m) => <option key={m}>{m}</option>)}</select>
              </div>
              <input name="target_url" placeholder="Target URL (optional)" />
              <textarea name="context" placeholder="Context (why this matters, customer question, source)" />
              <button className="primary">Add keyword</button>
              <span className="small muted">Approved keywords enter the research queue; they never create a public page automatically.</span>
            </form>
          </div>
          <div>
            <h2>Bulk add</h2>
            <form action={bulkKeywordsAction} className="stack"><H p="" />
              <textarea name="lines" placeholder={'one per line, optional: keyword | language | country\nFranck Muller Casablanca Doha | en | QA'} style={{ minHeight: 140 }} />
              <select name="country"><option value="">default country: none</option>{config.markets.map((m) => <option key={m}>{m}</option>)}</select>
              <input name="context" placeholder="Shared context (optional)" />
              <button className="primary">Import</button>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
