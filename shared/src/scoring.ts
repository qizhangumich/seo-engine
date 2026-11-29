/**
 * Opportunity prioritisation (spec §8, §8.4 step 4). A numeric score is produced ONLY when every
 * required input is known; otherwise score = null and the missing inputs are listed. Unknown is
 * never coerced to zero and a score is never fabricated.
 */
export type Level = 'low' | 'medium' | 'high';
export interface ScoreInputs {
  commercialIntent: Level | null; // from intent classification
  demand: Level | null;           // measured demand (GSC impressions etc.); null = not measured
  supplyFit: 'verified' | 'partial' | 'none' | 'unknown';
  confidence: Level;
  effort: Level;
}

const W: Record<Level, number> = { low: 1, medium: 2, high: 3 };

export function scoreOpportunity(x: ScoreInputs): { score: number | null; missing: string[] } {
  const missing: string[] = [];
  if (!x.commercialIntent) missing.push('commercial_intent');
  if (!x.demand) missing.push('measured_demand');
  if (x.supplyFit === 'unknown') missing.push('verified_supply');
  if (missing.length) return { score: null, missing };
  if (x.supplyFit === 'none') return { score: 0, missing };
  const supply = x.supplyFit === 'verified' ? 1 : 0.6;
  const raw = (W[x.commercialIntent!] * W[x.demand!] * W[x.confidence] * supply) / W[x.effort];
  return { score: Math.round((raw / 27) * 100), missing }; // 0-100 relative ordering only
}

/** Levels from measured 28-day impressions. Thresholds are deliberately coarse. */
export function demandLevel(impressions28d: number | null): Level | null {
  if (impressions28d == null) return null;
  return impressions28d >= 1000 ? 'high' : impressions28d >= 100 ? 'medium' : 'low';
}

export function intentLevel(intent: string | null | undefined): Level | null {
  if (!intent || intent === 'unknown') return null;
  return intent === 'transactional' ? 'high' : intent === 'commercial' ? 'high' : intent === 'navigational' ? 'medium' : 'low';
}

/** Expected CTR by position (coarse public-benchmark curve; used only to flag outliers for review). */
export function expectedCtr(position: number): number {
  if (position <= 1.5) return 0.25;
  if (position <= 3) return 0.12;
  if (position <= 5) return 0.06;
  if (position <= 10) return 0.025;
  return 0.01;
}
