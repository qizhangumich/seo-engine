/**
 * Validation gates for any copy the engine proposes for a public page (spec §2, §9).
 * Fail closed: a draft that trips a rule is not proposed for publication.
 */
const UNSUPPORTED = [
  /authori[sz]ed (dealer|retailer|reseller)/i, /official (dealer|retailer|store|boutique|partner|sponsor)/i, /\bwarrant(y|ies|ied)\b/i,
  /\bguarantee[ds]?\b/i, /\bcertified\b/i, /\bbrand[- ]new\b/i, /\bunworn\b/i, /\b(rating|reviews?)\b|★|⭐/i,
  /\b(cheapest|lowest price|best price)\b/i, /\blimited time\b|\bhurry\b|\bonly \d+ left\b/i, /\b28\s?%/i, /\b(MSRP|RRP)\b/i,
  /\b(sponsor(ed)?|official partner)\b/i, /\bguaranteed (ranking|results?)\b/i,
  /وكيل معتمد|ضمان|مضمون|معتمدة? رسمي|جديدة? كلياً|تقييم|مراجعات|أرخص|الراعي الرسمي/,
];
const PRICE = /(AED|SAR|QAR|KWD|BHD|OMR|USD|HKD|\$|درهم|ريال|دينار)\s?\d|\d[\d,.]*\s?(AED|SAR|QAR|KWD|BHD|OMR|USD|HKD|درهم|ريال|دينار)/i;

export function validatePublicCopy(text: string, opts: { allowPrices?: boolean } = {}): { passed: boolean; issues: string[] } {
  const issues: string[] = [];
  for (const re of UNSUPPORTED) if (re.test(text)) issues.push(`unsupported claim: /${re.source.slice(0, 50)}/`);
  if (!opts.allowPrices && PRICE.test(text)) issues.push('price mentioned without a verified, dated offer record');
  issues.push(...scanConfidential(text));
  return { passed: issues.length === 0, issues };
}

/** Confidential-field guard for anything that may leave the private control plane. */
const CONFIDENTIAL = [
  /supplier[_ ]?(price|cost)|cost[_ ]price|landed[_ ]cost|acquisition[_ ]price|min[_ ]margin/i,
  /serial (no|number)\s*[:#]/i,
  /-----BEGIN (RSA |EC )?PRIVATE KEY-----/, /sk-ant-[a-z0-9-]{10,}/i, /AIza[0-9A-Za-z_-]{30,}/, /ghp_[0-9A-Za-z]{30,}|github_pat_[0-9A-Za-z_]{30,}/,
  /postgres(ql)?:\/\/[^:\s]+:[^@\s]+@/i,
  /\+9(71|66|74|65|68|73)[\s-]?\d{1,2}[\s-]?\d{3}[\s-]?\d{4}/, // GCC phone numbers
];
export function scanConfidential(text: string): string[] {
  return CONFIDENTIAL.filter((re) => re.test(text)).map((re) => `confidential pattern: /${re.source.slice(0, 40)}/`);
}

/**
 * Repository/log scan: flags secrets and confidential fields that carry a VALUE (e.g. `supplier_price: 1234`),
 * so policy prose such as "never expose supplier costs" does not trip it.
 */
const CONFIDENTIAL_VALUES = [
  /(supplier[_ ]?(price|cost)|cost[_ ]price|landed[_ ]cost|acquisition[_ ]price)["']?\s*[:=]\s*["']?\d/i,
  ...CONFIDENTIAL.slice(1),
];
export function scanRepositoryText(text: string): string[] {
  return CONFIDENTIAL_VALUES.filter((re) => re.test(text)).map((re) => `confidential value: /${re.source.slice(0, 40)}/`);
}
