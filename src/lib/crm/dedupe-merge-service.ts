// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Dedupe & Merge Service (NEW-05, issue #211)
//
// Duplicate detection: leads in the same tenant scope are keyed on
// normalized businessName (case-insensitive, whitespace-collapsed) plus
// the normalized domain extracted from website OR email; candidate
// pairs carry an explicit similarity score.
//
// Merge: relations (leadCompany associations, custom field values,
// activities, tasks, communications) are moved onto the primary lead —
// WITHOUT overwriting values the primary already has — and the
// duplicate is deactivated NON-destructively: Lead.isActive is set to
// false, deletedAt is stamped and a merge marker is appended to notes
// so the original record stays fully auditable and reversible. The
// merge is written to the existing AuditLog.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { normalizeDomain } from './company-service';

// ── Normalization ───────────────────────────────────────────────────

/** Case-insensitive, whitespace-collapsed business name. */
export function normalizeBusinessName(name: string | null | undefined): string {
  return (name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Domain key for a lead: website domain when present, otherwise the
 * domain from the email address. Null when neither is known.
 */
export function leadDomainKey(lead: {
  website?: string | null;
  email?: string | null;
}): string | null {
  const fromWebsite = normalizeDomain(lead.website);
  if (fromWebsite) return fromWebsite;
  if (lead.email && lead.email.includes('@')) {
    return normalizeDomain(lead.email.split('@')[1]);
  }
  return null;
}

export interface DuplicateCandidateLead {
  id: string;
  businessName: string;
  website: string | null;
  email: string | null;
  city: string | null;
  country: string | null;
  createdAt: Date;
}

export interface DuplicateCandidate {
  primary: DuplicateCandidateLead;
  duplicate: DuplicateCandidateLead;
  score: number;
  reason: string;
}

// ── Detection ───────────────────────────────────────────────────────

export async function detectDuplicateLeads(params: {
  userId: string;
  orgId?: string | null;
}): Promise<{ candidates: DuplicateCandidate[]; scanned: number }> {
  if (!params.userId) return { candidates: [], scanned: 0 };
  // Only ACTIVE leads participate — merged/inactive leads are already
  // resolved duplicates and must not be reported again.
  const where: Record<string, unknown> = { userId: params.userId, isActive: true };
  if (params.orgId) where.orgId = params.orgId;
  const leads = (await db.lead.findMany({
    where,
    select: {
      id: true,
      businessName: true,
      website: true,
      email: true,
      city: true,
      country: true,
      createdAt: true,
    },
  })) as DuplicateCandidateLead[];

  // Group by normalized business name.
  const byName = new Map<string, DuplicateCandidateLead[]>();
  for (const lead of leads) {
    const key = normalizeBusinessName(lead.businessName);
    if (!key) continue;
    const group = byName.get(key) ?? [];
    group.push(lead);
    byName.set(key, group);
  }

  const candidates: DuplicateCandidate[] = [];
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    for (let a = 0; a < group.length; a++) {
      for (let b = a + 1; b < group.length; b++) {
        const first = group[a];
        const second = group[b];
        const domainA = leadDomainKey(first);
        const domainB = leadDomainKey(second);
        let score: number;
        let reason: string;
        if (domainA && domainB) {
          if (domainA === domainB) {
            score = 1.0;
            reason = 'Same business name and domain.';
          } else {
            score = 0.6;
            reason = 'Same business name but different domains.';
          }
        } else {
          score = 0.85;
          reason = 'Same business name (domain unknown on at least one lead).';
        }
        // Suggest the older lead as the surviving primary.
        const [primary, duplicate] =
          first.createdAt <= second.createdAt ? [first, second] : [second, first];
        candidates.push({ primary, duplicate, score, reason });
      }
    }
  }
  candidates.sort((x, y) => y.score - x.score);
  return { candidates, scanned: leads.length };
}

// ── Merge ──────────────────────────────────────────────────────────

export type MergeResultCode = 'validation' | 'not_found' | 'conflict';

export type MergeResult =
  | { ok: true; primaryId: string; duplicateId: string; moved: Record<string, number> }
  | { ok: false; error: string; code: MergeResultCode };

export async function mergeLeads(params: {
  primaryId: string;
  duplicateId: string;
  userId: string;
}): Promise<MergeResult> {
  const { primaryId, duplicateId, userId } = params;
  if (!primaryId || !duplicateId) {
    return { ok: false, error: 'primaryId and duplicateId are required.', code: 'validation' };
  }
  if (primaryId === duplicateId) {
    return { ok: false, error: 'A lead cannot be merged into itself.', code: 'validation' };
  }
  // Tenant guard on both sides.
  const primary = await db.lead.findFirst({ where: { id: primaryId, userId } });
  if (!primary) {
    return { ok: false, error: 'Primary lead not found in your workspace.', code: 'not_found' };
  }
  const duplicate = await db.lead.findFirst({ where: { id: duplicateId, userId } });
  if (!duplicate) {
    return { ok: false, error: 'Duplicate lead not found in your workspace.', code: 'not_found' };
  }
  if (!duplicate.isActive) {
    return {
      ok: false,
      error: 'The duplicate lead is already merged/inactive.',
      code: 'conflict',
    };
  }

  const moved: Record<string, number> = {
    leadCompany: 0,
    customFieldValues: 0,
    activities: 0,
    tasks: 0,
    communications: 0,
  };

  // Lead↔company associations: keep the primary's association when both
  // leads are linked to the same company (unique(leadId, companyId)).
  const associations = (await db.leadCompany.findMany({
    where: { leadId: duplicate.id },
    select: { id: true, companyId: true, relationship: true, title: true, isPrimary: true },
  })) as { id: string; companyId: string }[];
  for (const association of associations) {
    const existingOnPrimary = await db.leadCompany.findFirst({
      where: { leadId: primary.id, companyId: association.companyId },
      select: { id: true },
    });
    if (existingOnPrimary) continue; // never overwrite the primary's data
    await db.leadCompany.update({
      where: { id: association.id },
      data: { leadId: primary.id },
    });
    moved.leadCompany += 1;
  }

  // Custom field values: move only definitions the primary has no value
  // for (unique(definitionId, entityId) — don't overwrite existing).
  const values = (await db.customFieldValue.findMany({
    where: { entityType: 'lead', entityId: duplicate.id },
    select: { id: true, definitionId: true, value: true },
  })) as { id: string; definitionId: string; value: string | null }[];
  for (const value of values) {
    const existingOnPrimary = await db.customFieldValue.findFirst({
      where: { definitionId: value.definitionId, entityId: primary.id },
      select: { id: true },
    });
    if (existingOnPrimary) continue; // primary keeps its own value
    await db.customFieldValue.update({
      where: { id: value.id },
      data: { entityId: primary.id },
    });
    moved.customFieldValues += 1;
  }

  // Activity timeline (existing LeadActivity — reused, not rebuilt).
  const activities = await db.leadActivity.updateMany({
    where: { leadId: duplicate.id },
    data: { leadId: primary.id },
  });
  moved.activities = activities?.count ?? 0;

  // Tasks / follow-ups (existing Task model — reused).
  const tasks = await db.task.updateMany({
    where: { leadId: duplicate.id },
    data: { leadId: primary.id },
  });
  moved.tasks = tasks?.count ?? 0;

  // Communications (model exists in the schema — moved as well).
  const communications = await db.communication.updateMany({
    where: { leadId: duplicate.id },
    data: { leadId: primary.id },
  });
  moved.communications = communications?.count ?? 0;

  // NON-destructive duplicate handling: the Lead model carries
  // isActive + deletedAt, so the duplicate is deactivated and marked in
  // notes instead of being deleted. The row survives for audit and
  // can be reactivated; it drops out of active lists and dedupe scans.
  const mergeMarker = `[merged into ${primary.id} on ${new Date().toISOString()}]`;
  const preservedNotes = duplicate.notes ? `${duplicate.notes} ${mergeMarker}` : mergeMarker;
  await db.lead.update({
    where: { id: duplicate.id },
    data: {
      isActive: false,
      deletedAt: new Date(),
      notes: preservedNotes,
    },
  });

  // Full audit trail via the existing AuditLog.
  await db.auditLog.create({
    data: {
      userId,
      action: 'leads_merged',
      resource: 'lead',
      resourceId: primary.id,
      details: JSON.stringify({
        primaryId: primary.id,
        duplicateId: duplicate.id,
        duplicateBusinessName: duplicate.businessName,
        moved,
      }),
    },
  });

  return { ok: true, primaryId: primary.id, duplicateId: duplicate.id, moved };
}
