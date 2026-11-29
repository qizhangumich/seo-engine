import type { Q } from './db';
import { isoDate, num } from './db';
import { normalizeKeyword } from './text';

export interface WindowAgg { clicks: number; impressions: number; ctr: number | null; position: number | null }
export interface KeywordMetrics { d7: WindowAgg | null; prev7: WindowAgg | null; d28: WindowAgg | null; prev28: WindowAgg | null; topPage: string | null }

/** Is Search Console data present for this project at all? Without it, every metric is unknown (not zero). */
export async function gscDataThrough(q: Q, projectId: string): Promise<string | null> {
  const [r] = await q.query<{ d: unknown }>('select max(date) as d from gsc_rows where project_id = $1', [projectId]);
  return isoDate(r?.d);
}

/**
 * Per-query aggregates for the last 7/28 days and the preceding comparable periods, keyed by
 * normalized query text. Windows end at the latest available GSC date (data lags), not "today".
 */
export async function queryMetrics(q: Q, projectId: string, filters: { country?: string | null; device?: string | null } = {}): Promise<{ through: string | null; byQuery: Map<string, KeywordMetrics> }> {
  const through = await gscDataThrough(q, projectId);
  const byQuery = new Map<string, KeywordMetrics>();
  if (!through) return { through, byQuery };
  const rows = await q.query<{ query: string; win: string; clicks: unknown; impressions: unknown; pos_w: unknown; top_page: string }>(
    `with base as (
       select query, page, clicks, impressions, position,
         case when date > $2::date - 7 then 'd7' when date > $2::date - 14 then 'prev7' end as w7,
         case when date > $2::date - 28 then 'd28' when date > $2::date - 56 then 'prev28' end as w28
       from gsc_rows where project_id = $1 and date > $2::date - 56
         and ($3::text is null or country = $3) and ($4::text is null or device = $4))
     select query, win, sum(clicks) as clicks, sum(impressions) as impressions, sum(position * impressions) as pos_w,
            (array_agg(page order by impressions desc))[1] as top_page
       from (select query, page, clicks, impressions, position, w7 as win from base where w7 is not null
             union all select query, page, clicks, impressions, position, w28 from base where w28 is not null) x
      group by query, win`, [projectId, through, filters.country ?? null, filters.device ?? null]);
  for (const r of rows) {
    const k = normalizeKeyword(r.query);
    const m = byQuery.get(k) ?? { d7: null, prev7: null, d28: null, prev28: null, topPage: null };
    const prev = m[r.win as keyof Omit<KeywordMetrics, 'topPage'>];
    const clicks = (num(r.clicks) ?? 0) + (prev?.clicks ?? 0);
    const impressions = (num(r.impressions) ?? 0) + (prev?.impressions ?? 0);
    const posW = (num(r.pos_w) ?? 0) + (prev?.position != null ? prev.position * prev.impressions : 0);
    m[r.win as 'd7'] = { clicks, impressions, ctr: impressions ? clicks / impressions : null, position: impressions ? posW / impressions : null };
    if (r.win === 'd28') m.topPage = r.top_page;
    byQuery.set(k, m);
  }
  return { through, byQuery };
}

export const pctChange = (cur: number | null | undefined, prev: number | null | undefined) =>
  cur == null || prev == null || prev === 0 ? null : (cur - prev) / prev;

/** Site-wide GSC totals for a window ending at `through`. */
export async function gscTotals(q: Q, projectId: string, through: string, days: number, offsetDays = 0, intentFilter?: Set<string>) {
  const rows = await q.query<{ query: string; clicks: unknown; impressions: unknown; pos_w: unknown }>(
    `select query, sum(clicks) clicks, sum(impressions) impressions, sum(position * impressions) pos_w from gsc_rows
      where project_id = $1 and date <= $2::date - $4::int and date > $2::date - $4::int - $3::int group by query`,
    [projectId, through, days, offsetDays]);
  let clicks = 0, impressions = 0, posW = 0;
  for (const r of rows) {
    if (intentFilter && !intentFilter.has(normalizeKeyword(r.query))) continue;
    clicks += num(r.clicks) ?? 0; impressions += num(r.impressions) ?? 0; posW += num(r.pos_w) ?? 0;
  }
  return { clicks, impressions, ctr: impressions ? clicks / impressions : null, position: impressions ? posW / impressions : null };
}
