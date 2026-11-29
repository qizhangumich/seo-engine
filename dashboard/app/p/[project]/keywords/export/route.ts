import { requireProject } from '@/lib/server';
import { loadKeywords } from '@/lib/keywords';

export const dynamic = 'force-dynamic';

const esc = (v: unknown) => {
  const s = v == null ? '' : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; // CSV formula-injection guard
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export async function GET(req: Request, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  const { db, config } = await requireProject(project, 'read');
  const sp = Object.fromEntries(new URL(req.url).searchParams);
  const { rows, through } = await loadKeywords(db, project, sp, config.thresholds.striking_distance, config.thresholds.min_impressions_for_ctr_test);
  const head = ['keyword', 'language', 'country', 'intent', 'cluster', 'target_url', 'source', 'status', 'impressions_28d', 'clicks_28d', 'ctr_28d', 'avg_position_28d', 'clicks_prev_28d', 'opportunity', 'next_action', 'gsc_data_through'];
  const lines = [head.join(',')];
  for (const r of rows) {
    const d = r.m?.d28;
    // unknown stays empty (not 0) when GSC is not connected
    lines.push([r.keyword, r.language, r.country, r.intent, r.cluster, r.target_url, r.source, r.status,
      r.m ? d?.impressions ?? 0 : '', r.m ? d?.clicks ?? 0 : '', r.m && d?.ctr != null ? d.ctr.toFixed(4) : '', r.m && d?.position != null ? d.position.toFixed(2) : '',
      r.m ? r.m.prev28?.clicks ?? 0 : '', r.opportunity, r.next_action, through ?? 'unknown'].map(esc).join(','));
  }
  return new Response('﻿' + lines.join('\n'), {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${project}-keywords-${new Date().toISOString().slice(0, 10)}.csv"` },
  });
}
