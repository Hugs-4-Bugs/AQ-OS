// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Lead Audit Event Logger
// Phase 7: Centralized audit logging for lead operations
// ═══════════════════════════════════════════════════════════════════

import { recordAuditEvent } from '@/lib/security/audit-chain';

export type LeadAuditAction =
  | 'lead_discovered'
  | 'lead_imported'
  | 'lead_exported'
  | 'lead_deleted'
  | 'lead_updated'
  | 'lead_enriched'
  | 'stage_changed'
  | 'discovery_started'
  | 'discovery_completed'
  | 'discovery_failed'
  | 'export_generated'
  | 'duplicate_prevented'
  | 'leads_merged'
  | 'note_added';

/**
 * Log a lead-related audit event.
 * Silently fails — never blocks the main flow.
 */
export async function logAuditEvent(
  userId: string,
  action: LeadAuditAction | string,
  metadata?: Record<string, unknown>,
  resourceId?: string
): Promise<void> {
  // Route all lead events through the same tamper-evident sequence and
  // hash-chain writer used by security and workspace lifecycle events.
  await recordAuditEvent({
    actorId: userId,
    action,
    details: metadata,
    resource: 'lead',
    resourceId: resourceId || undefined,
  });
}
