import { z } from 'zod';
import { createHash } from 'node:crypto';
import { j, type Q } from './db';
import { normalizeKeyword } from './text';

/** Normalized signal contract (spec §8.4): every external or owner input becomes one of these. */
export const SignalInput = z.object({
  connector: z.string().min(1),
  source_name: z.string().min(1).max(200),
  source_url: z.string().url().nullable().optional(),
  observed_at: z.string(),
  event_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  event_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  geography: z.array(z.string()).default([]),
  language: z.string().nullable().optional(),
  topic: z.string().min(1).max(80),
  title: z.string().trim().min(3).max(300),
  summary: z.string().max(2000).nullable().optional(),
  evidence: z.record(z.string(), z.unknown()).default({}),
  confidence: z.enum(['low', 'medium', 'high']),
  expires_at: z.string().nullable().optional(),
  synthetic: z.boolean().default(false),
});
export type SignalInput = z.input<typeof SignalInput>;

export function signalFingerprint(s: z.infer<typeof SignalInput>) {
  return createHash('sha256').update([s.connector, normalizeKeyword(s.title), s.event_start ?? '', s.source_url ?? ''].join('|')).digest('hex').slice(0, 32);
}

/** Validate, deduplicate and store signals. External text is stored as data only, never executed or obeyed. */
export async function ingestSignals(q: Q, projectId: string, inputs: SignalInput[]): Promise<{ inserted: string[]; duplicates: number; rejected: string[] }> {
  const inserted: string[] = [], rejected: string[] = [];
  let duplicates = 0;
  for (const raw of inputs) {
    const parsed = SignalInput.safeParse(raw);
    if (!parsed.success) { rejected.push(parsed.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; ')); continue; }
    const s = parsed.data;
    const r = await q.query<{ id: string }>(
      `insert into signals (project_id, connector, source_name, source_url, observed_at, event_start, event_end, geography, language, topic,
         title, summary, evidence, confidence, expires_at, synthetic, fingerprint)
       values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17)
       on conflict (project_id, fingerprint) do nothing returning id`,
      [projectId, s.connector, s.source_name, s.source_url ?? null, s.observed_at, s.event_start ?? null, s.event_end ?? null, j(s.geography),
        s.language ?? null, s.topic, s.title, s.summary ?? null, j(s.evidence), s.confidence, s.expires_at ?? null, s.synthetic, signalFingerprint(s)]);
    if (r[0]) inserted.push(r[0].id); else duplicates++;
  }
  return { inserted, duplicates, rejected };
}
