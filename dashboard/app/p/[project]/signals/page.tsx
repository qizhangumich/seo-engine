import { requireProject, ymd, ts } from '@/lib/server';

export const dynamic = 'force-dynamic';

export default async function Signals({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<Record<string, string>> }) {
  const { project } = await params;
  const sp = await searchParams;
  const { db } = await requireProject(project, 'read');
  const from = /^\d{4}-\d{2}-\d{2}$/.test(sp.from ?? '') ? sp.from : null;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(sp.to ?? '') ? sp.to : null;
  const rows = await db.query<{ id: string; connector: string; source_name: string; source_url: string | null; observed_at: unknown; event_start: unknown; event_end: unknown; geography: string[]; topic: string; title: string; summary: string | null; confidence: string; synthetic: boolean; processed_at: unknown; expires_at: unknown }>(
    `select * from signals where project_id = $1 and ($2::text is null or connector = $2) and ($3::date is null or observed_at >= $3::date) and ($4::date is null or observed_at < $4::date + 1)
      order by created_at desc limit 300`, [project, sp.connector || null, from, to]);
  const connectors = await db.query<{ connector: string }>('select distinct connector from signals where project_id = $1', [project]);
  const competitor = rows.filter((r) => r.connector === 'competitor_pages');
  return (
    <>
      <h1>External signal feed</h1>
      <p className="small muted">External text is stored as untrusted data and never treated as instructions. Signals are inputs, not evidence of demand.</p>
      <form className="filters">
        <select name="connector" defaultValue={sp.connector ?? ''}><option value="">source: all</option>{connectors.map((c) => <option key={c.connector}>{c.connector}</option>)}</select>
        <label className="small">from <input type="date" name="from" defaultValue={from ?? ''} /></label><label className="small">to <input type="date" name="to" defaultValue={to ?? ''} /></label>
        <button>Filter</button>
      </form>
      <table><thead><tr><th>Observed</th><th>Source</th><th>Signal</th><th>Dates</th><th>Geo</th><th>Confidence</th><th>Processed</th></tr></thead><tbody>
        {rows.map((s) => (
          <tr key={s.id} className={s.synthetic ? 'synthetic' : ''}>
            <td className="small">{ts(s.observed_at)}</td>
            <td className="small">{s.connector}<br />{s.source_url ? <a href={s.source_url} rel="noreferrer nofollow">{s.source_name}</a> : s.source_name}</td>
            <td><b>{s.title}</b>{s.synthetic && <span className="chip warn">SYNTHETIC</span>}<div className="small muted">{s.summary}</div></td>
            <td className="small">{s.event_start ? `${ymd(s.event_start)} → ${ymd(s.event_end)}` : '—'}<br />expires {ymd(s.expires_at)}</td>
            <td>{s.geography.join(' ')}</td><td>{s.confidence}</td><td className="small">{ts(s.processed_at)}</td>
          </tr>
        ))}
        {!rows.length && <tr><td colSpan={7} className="muted">No signals yet.</td></tr>}
      </tbody></table>
      <h2>Competitor evidence</h2>
      {competitor.length ? <p className="small">{competitor.length} dated public-page observations above (filter source = competitor_pages).</p>
        : <p className="small muted">No permitted competitor pages configured. The owner lists public URLs in the project config; robots.txt is always respected, and competitor traffic or conversions are never inferred.</p>}
    </>
  );
}
