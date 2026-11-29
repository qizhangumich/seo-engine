import { requireProject, ymd } from '@/lib/server';
import { Notice } from '../../../ui';
import { leadsAction } from '../actions';

export const dynamic = 'force-dynamic';

export default async function Leads({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<Record<string, string>> }) {
  const { project } = await params;
  const sp = await searchParams;
  const { db, config, user } = await requireProject(project, 'read');
  const rows = await db.query<{ period_start: unknown; period_end: unknown; qualified_inquiries: number | null; orders: number | null; contribution_profit: unknown; currency: string | null; attribution_note: string | null; entered_by: string; entered_at: unknown }>(
    'select * from lead_aggregates where project_id = $1 order by period_end desc limit 104', [project]);
  const canSeeMoney = user.role === 'owner';
  return (
    <>
      <Notice searchParams={sp} />
      <h1>Leads & sales (manual weekly aggregates)</h1>
      <p className="small muted">Aggregates only: never enter names, phone numbers or message content. Empty fields stay unknown. A WhatsApp click is never counted as a lead or sale.</p>
      <p className="small"><b>Qualified inquiry definition (provisional until owner confirms):</b> {config.qualified_inquiry_definition}</p>
      <table><thead><tr><th>Period</th><th>Qualified inquiries</th><th>Orders</th>{canSeeMoney && <th>Contribution profit</th>}<th>Attribution note</th><th>Entered</th></tr></thead><tbody>
        {rows.map((r, i) => (
          <tr key={i}><td>{ymd(r.period_start)} → {ymd(r.period_end)}</td>
            <td className="num">{r.qualified_inquiries ?? <span className="muted">unknown</span>}</td><td className="num">{r.orders ?? <span className="muted">unknown</span>}</td>
            {canSeeMoney && <td className="num">{r.contribution_profit == null ? <span className="muted">unknown</span> : `${Number(r.contribution_profit).toLocaleString()} ${r.currency ?? ''}`}</td>}
            <td className="small">{r.attribution_note}</td><td className="small">{r.entered_by} {ymd(r.entered_at)}</td></tr>
        ))}
        {!rows.length && <tr><td colSpan={6} className="muted">No data entered: qualified inquiries, sales and profit are unknown.</td></tr>}
      </tbody></table>
      {user.role !== 'viewer' && (
        <>
          <h2>Enter a week</h2>
          <form action={leadsAction} className="stack">
            <input type="hidden" name="project" value={project} /><input type="hidden" name="back" value={`/p/${project}/leads`} />
            <div className="filters"><label>From <input type="date" name="period_start" required /></label><label>To <input type="date" name="period_end" required /></label></div>
            <div className="filters">
              <input name="qualified_inquiries" type="number" min={0} placeholder="Qualified organic inquiries" />
              <input name="orders" type="number" min={0} placeholder="Orders (organic-attributed)" />
              {canSeeMoney && <><input name="contribution_profit" type="number" step="0.01" placeholder="Contribution profit" /><input name="currency" placeholder="AED" maxLength={3} style={{ width: 70 }} /></>}
            </div>
            <input name="attribution_note" placeholder="How attributed (e.g. first message referenced organic landing page)" maxLength={500} />
            <button className="primary">Save week</button>
          </form>
        </>
      )}
    </>
  );
}
