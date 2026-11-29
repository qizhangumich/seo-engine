import { queryMetrics, pctChange, normalizeKeyword, type Db, type KeywordMetrics } from '@seo/shared';

export interface KeywordRow {
  id: string; keyword: string; normalized: string; language: string; country: string | null; intent: string; cluster: string | null; target_url: string | null;
  source: string; status: string; context: string | null; next_action: string | null; updated_at: unknown;
  m: KeywordMetrics | null; opportunity: string | null;
}
export interface KeywordFilters { q?: string; language?: string; country?: string; intent?: string; status?: string; source?: string; sort?: string; device?: string }

/** Keyword universe joined with measured GSC metrics. No GSC data -> metrics are null (unknown). */
export async function loadKeywords(db: Db, project: string, f: KeywordFilters, striking: [number, number], minImpr: number) {
  const rows = await db.query<Omit<KeywordRow, 'm' | 'opportunity'>>(
    `select id, keyword, normalized, language, country, intent, cluster, target_url, source, status, context, next_action, updated_at from keywords
      where project_id = $1 and ($2::text is null or language = $2) and ($3::text is null or country = $3) and ($4::text is null or intent = $4)
        and ($5::text is null or status = $5) and ($6::text is null or source = $6) and ($7::text is null or normalized like '%' || $7 || '%')
        and ($5::text is not null or status <> 'archived')
      order by updated_at desc limit 2000`,
    [project, f.language || null, f.country || null, f.intent || null, f.status || null, f.source || null, f.q ? normalizeKeyword(f.q) : null]);
  const { through, byQuery } = await queryMetrics(db, project, { country: f.country || null, device: f.device || null });
  const out: KeywordRow[] = rows.map((r) => {
    const m = through ? byQuery.get(r.normalized) ?? { d7: null, prev7: null, d28: null, prev28: null, topPage: null } : null;
    let opportunity: string | null = null;
    const d = m?.d28;
    if (d?.position != null && d.position >= striking[0] && d.position <= striking[1] && d.impressions >= minImpr) opportunity = 'striking distance';
    else if (d && d.impressions >= minImpr && (d.ctr ?? 0) < 0.01 && (d.position ?? 99) <= 10) opportunity = 'low CTR';
    else if (m && !d && r.source !== 'gsc_observed') opportunity = 'no impressions yet';
    return { ...r, m, opportunity };
  });
  const val = (r: KeywordRow) => {
    switch (f.sort) {
      case 'impressions': return r.m?.d28?.impressions ?? -1;
      case 'clicks': return r.m?.d28?.clicks ?? -1;
      case 'position': return -(r.m?.d28?.position ?? 999);
      case 'change': return pctChange(r.m?.d28?.clicks, r.m?.prev28?.clicks) ?? -999;
      default: return 0;
    }
  };
  if (f.sort) out.sort((a, b) => val(b) - val(a));
  return { rows: out, through };
}
