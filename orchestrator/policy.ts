/**
 * Autonomy & approval policy (spec §9). Read-only audits, ingestion, reporting, backlog updates and
 * drafts run automatically. Everything that changes the public website or spends money needs approval.
 */
export const AUTOMATIC = ['read_only_audit', 'authorized_ingestion', 'reporting', 'backlog_update', 'draft_generation'] as const;

export const REQUIRES_APPROVAL = [
  'new_public_claim', 'price_or_stock_change', 'arabic_commercial_copy', 'domain_migration', 'indexing_directive',
  'paid_tool', 'external_outreach', 'material_site_change', 'connector_activation', 'project_activation', 'ai_budget_change',
] as const;

export type Operation = (typeof AUTOMATIC)[number] | (typeof REQUIRES_APPROVAL)[number];

export function requiresApproval(op: Operation): boolean {
  return (REQUIRES_APPROVAL as readonly string[]).includes(op);
}

/** Owner-approved allowlist for automatic low-risk deterministic fixes. Empty until the owner approves one. */
export const AUTO_FIX_ALLOWLIST: readonly string[] = [];

export function assertAllowed(op: Operation, approved: boolean) {
  if (requiresApproval(op) && !approved) throw new Error(`policy: "${op}" requires owner approval`);
}
