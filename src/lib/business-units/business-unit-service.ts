// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Business Unit Service (NEW-11 S5, issue #255)
//
// Workspace sub-groupings used as the ACCESS BOUNDARY for rollup
// reporting (see report-service.computeUnitRollup).
//
// HONEST boundaries:
// - Business units are a WORKSPACE capability: the model requires a
//   non-null orgId, so personal-scope requests are refused with a
//   clear validation error instead of silently misplacing data.
// - Unit DDL (create/update/delete, member management) is
//   OWNER/ADMIN-ONLY.
// - Unit + member READS are available to every workspace member (the
//   guarded surface is the rollup computation, not the org chart).
// - addUnitMember verifies the target user is an ACTIVE OrgMember of
//   the same organization — cross-tenant users are refused.
// - Deleting a unit removes its member rows and DETACHES saved
//   reports (unitId → null, reported as reportsDetached) so no saved
//   report silently points at a missing unit. The detached reports
//   fall back to workspace-wide visibility rules.
// - Member add/remove is audited under the spec catalog's
//   business_unit_updated action with an explicit change marker.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ── Vocabulary ──────────────────────────────────────────────────────

export const BUSINESS_UNIT_MEMBER_ROLES = ['member', 'lead'] as const;
export type BusinessUnitMemberRole = (typeof BUSINESS_UNIT_MEMBER_ROLES)[number];

export const MAX_UNIT_NAME_LENGTH = 100;

export type BusinessUnitResultCode =
  | 'validation'
  | 'not_found'
  | 'conflict'
  | 'forbidden'
  | 'invalid_input';

export type BusinessUnitResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: BusinessUnitResultCode };

// ── Types ───────────────────────────────────────────────────────────

export interface UnitScopeInput {
  /** Workspace scope owner id (org owner for enterprise scope). */
  userId: string;
  /** MUST be a workspace (org) scope — null is refused for units. */
  orgId: string | null;
  actorId: string;
  actorRole: string;
}

// ── Helpers ─────────────────────────────────────────────────────────

/**
 * Business units are a workspace capability — orgId is REQUIRED. On
 * success the returned orgId is narrowed to a non-null string.
 */
function requireWorkspaceScope(orgId: string | null):
  | { ok: true; orgId: string }
  | { ok: false; error: string; code: 'validation' } {
  if (!orgId) {
    return {
      ok: false,
      error: 'business units are a workspace capability — they cannot be created in personal scope',
      code: 'validation',
    };
  }
  return { ok: true, orgId };
}

function assertUnitAdmin(input: UnitScopeInput): { ok: true } | { ok: false; error: string; code: 'forbidden' } {
  if (input.actorRole !== 'owner' && input.actorRole !== 'admin') {
    return {
      ok: false,
      error: 'Business units can only be managed by workspace owners and admins.',
      code: 'forbidden',
    };
  }
  return { ok: true };
}

function validateUnitName(name: unknown): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof name !== 'string') return { ok: false, error: 'Unit name must be a string.' };
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_UNIT_NAME_LENGTH) {
    return {
      ok: false,
      error: `Unit name must be 1-${MAX_UNIT_NAME_LENGTH} characters.`,
    };
  }
  return { ok: true, name: trimmed };
}

async function writeAudit(entry: {
  userId: string;
  action: string;
  resource: string;
  resourceId?: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    await db.auditLog.create({
      data: {
        userId: entry.userId,
        action: entry.action,
        resource: entry.resource,
        resourceId: entry.resourceId ?? null,
        details: entry.details ? JSON.stringify(entry.details) : null,
      },
    });
  } catch {
    // Best-effort audit (house convention).
  }
}

/** Tenant-scoped unit load (org + workspace owner). */
function loadUnit(unitId: string, userId: string, orgId: string) {
  return db.businessUnit.findFirst({
    where: { id: unitId, userId, orgId },
  });
}

// ── Unit DDL ───────────────────────────────────────────────────────

export async function createBusinessUnit(input: UnitScopeInput & {
  name: string;
  description?: string | null;
}): Promise<BusinessUnitResult<{ unit: Record<string, unknown> }>> {
  const ws = requireWorkspaceScope(input.orgId);
  if (!ws.ok) return ws;
  const gate = assertUnitAdmin(input);
  if (!gate.ok) return gate;
  const orgId = ws.orgId;

  const name = validateUnitName(input.name);
  if (!name.ok) return { ok: false, error: name.error, code: 'validation' };

  const clash = await db.businessUnit.findFirst({
    where: { orgId, name: name.name },
    select: { id: true },
  });
  if (clash) {
    return {
      ok: false,
      error: `A business unit named "${name.name}" already exists in this workspace.`,
      code: 'conflict',
    };
  }

  const unit = await db.businessUnit.create({
    data: {
      userId: input.userId,
      orgId,
      name: name.name,
      description:
        typeof input.description === 'string' && input.description.trim() !== ''
          ? input.description.trim()
          : null,
      createdBy: input.actorId,
    },
  });

  await writeAudit({
    userId: input.actorId,
    action: 'business_unit_created',
    resource: 'business_unit',
    resourceId: (unit as { id: string }).id,
    details: { name: name.name, orgId },
  });

  return { ok: true, unit: unit as Record<string, unknown> };
}

export async function updateBusinessUnit(input: UnitScopeInput & {
  unitId: string;
  name?: string;
  description?: string | null;
}): Promise<BusinessUnitResult<{ unit: Record<string, unknown> }>> {
  const ws = requireWorkspaceScope(input.orgId);
  if (!ws.ok) return ws;
  const gate = assertUnitAdmin(input);
  if (!gate.ok) return gate;
  const orgId = ws.orgId;

  const unit = await loadUnit(input.unitId, input.userId, orgId);
  if (!unit) {
    return { ok: false, error: 'Business unit not found in this workspace.', code: 'not_found' };
  }
  const current = unit as { id: string; name: string };

  const data: Record<string, unknown> = {};
  if (input.name !== undefined) {
    const name = validateUnitName(input.name);
    if (!name.ok) return { ok: false, error: name.error, code: 'validation' };
    if (name.name !== current.name) {
      const clash = await db.businessUnit.findFirst({
        where: { orgId, name: name.name },
        select: { id: true },
      });
      if (clash) {
        return {
          ok: false,
          error: `A business unit named "${name.name}" already exists in this workspace.`,
          code: 'conflict',
        };
      }
    }
    data.name = name.name;
  }
  if (input.description !== undefined) {
    data.description =
      typeof input.description === 'string' && input.description.trim() !== ''
        ? input.description.trim()
        : null;
  }

  if (Object.keys(data).length === 0) {
    return { ok: true, unit: unit as Record<string, unknown> };
  }

  const updated = await db.businessUnit.update({
    where: { id: current.id },
    data,
  });

  await writeAudit({
    userId: input.actorId,
    action: 'business_unit_updated',
    resource: 'business_unit',
    resourceId: current.id,
    details: { fields: Object.keys(data), orgId },
  });

  return { ok: true, unit: updated as Record<string, unknown> };
}

export async function deleteBusinessUnit(input: UnitScopeInput & {
  unitId: string;
}): Promise<BusinessUnitResult<{ deleted: true; reportsDetached: number }>> {
  const ws = requireWorkspaceScope(input.orgId);
  if (!ws.ok) return ws;
  const gate = assertUnitAdmin(input);
  if (!gate.ok) return gate;
  const orgId = ws.orgId;

  const unit = await loadUnit(input.unitId, input.userId, orgId);
  if (!unit) {
    return { ok: false, error: 'Business unit not found in this workspace.', code: 'not_found' };
  }
  const current = unit as { id: string; name: string };

  // Saved reports pointing at this unit are DETACHED (unitId → null)
  // — never left dangling. The count is reported honestly.
  const detached = await db.customObjectReport.updateMany({
    where: { unitId: current.id },
    data: { unitId: null },
  });
  const reportsDetached = (detached as { count?: number })?.count ?? 0;

  await db.businessUnitMember.deleteMany({ where: { unitId: current.id } });
  await db.businessUnit.delete({ where: { id: current.id } });

  await writeAudit({
    userId: input.actorId,
    action: 'business_unit_deleted',
    resource: 'business_unit',
    resourceId: current.id,
    details: { name: current.name, orgId, reportsDetached },
  });

  return { ok: true, deleted: true, reportsDetached };
}

// ── Unit reads (workspace members) ─────────────────────────────────

export async function listBusinessUnits(input: {
  userId: string;
  orgId: string | null;
}): Promise<BusinessUnitResult<{ units: Record<string, unknown>[] }>> {
  const ws = requireWorkspaceScope(input.orgId);
  if (!ws.ok) return ws;

  const units = await db.businessUnit.findMany({
    where: { userId: input.userId, orgId: ws.orgId },
    orderBy: { createdAt: 'asc' },
  });
  return { ok: true, units: units as Record<string, unknown>[] };
}

export async function getBusinessUnit(input: {
  unitId: string;
  userId: string;
  orgId: string | null;
}): Promise<BusinessUnitResult<{ unit: Record<string, unknown> }>> {
  const ws = requireWorkspaceScope(input.orgId);
  if (!ws.ok) return ws;

  const unit = await loadUnit(input.unitId, input.userId, ws.orgId);
  if (!unit) {
    return { ok: false, error: 'Business unit not found in this workspace.', code: 'not_found' };
  }
  return { ok: true, unit: unit as Record<string, unknown> };
}

// ── Unit members ────────────────────────────────────────────────────

export async function addUnitMember(input: UnitScopeInput & {
  unitId: string;
  memberUserId: string;
  role?: string;
}): Promise<BusinessUnitResult<{ member: Record<string, unknown> }>> {
  const ws = requireWorkspaceScope(input.orgId);
  if (!ws.ok) return ws;
  const gate = assertUnitAdmin(input);
  if (!gate.ok) return gate;
  const orgId = ws.orgId;

  if (typeof input.memberUserId !== 'string' || input.memberUserId.trim() === '') {
    return { ok: false, error: 'memberUserId must be a non-empty string.', code: 'invalid_input' };
  }
  const role = input.role === undefined || input.role === null ? 'member' : input.role;
  if (!BUSINESS_UNIT_MEMBER_ROLES.includes(role as BusinessUnitMemberRole)) {
    return {
      ok: false,
      error: `Unit member role must be one of: ${BUSINESS_UNIT_MEMBER_ROLES.join(', ')}.`,
      code: 'invalid_input',
    };
  }

  const unit = await loadUnit(input.unitId, input.userId, orgId);
  if (!unit) {
    return { ok: false, error: 'Business unit not found in this workspace.', code: 'not_found' };
  }

  // The target user must be an ACTIVE member of the SAME org — this
  // is the cross-tenant refusal point.
  const orgMember = await db.orgMember.findFirst({
    where: { orgId, userId: input.memberUserId, status: 'active' },
    select: { id: true },
  });
  if (!orgMember) {
    return {
      ok: false,
      error: 'That user is not an active member of this workspace.',
      code: 'validation',
    };
  }

  const existing = await db.businessUnitMember.findFirst({
    where: { unitId: input.unitId, userId: input.memberUserId },
    select: { id: true },
  });
  if (existing) {
    return {
      ok: false,
      error: 'That user is already a member of this business unit.',
      code: 'conflict',
    };
  }

  const member = await db.businessUnitMember.create({
    data: {
      unitId: input.unitId,
      userId: input.memberUserId,
      role,
    },
  });

  await writeAudit({
    userId: input.actorId,
    action: 'business_unit_updated',
    resource: 'business_unit_member',
    resourceId: (member as { id: string }).id,
    details: { change: 'member_added', unitId: input.unitId, memberUserId: input.memberUserId, role },
  });

  return { ok: true, member: member as Record<string, unknown> };
}

export async function removeUnitMember(input: UnitScopeInput & {
  unitId: string;
  memberUserId: string;
}): Promise<BusinessUnitResult<{ removed: true }>> {
  const ws = requireWorkspaceScope(input.orgId);
  if (!ws.ok) return ws;
  const gate = assertUnitAdmin(input);
  if (!gate.ok) return gate;
  const orgId = ws.orgId;

  if (typeof input.memberUserId !== 'string' || input.memberUserId.trim() === '') {
    return { ok: false, error: 'memberUserId must be a non-empty string.', code: 'invalid_input' };
  }

  const unit = await loadUnit(input.unitId, input.userId, orgId);
  if (!unit) {
    return { ok: false, error: 'Business unit not found in this workspace.', code: 'not_found' };
  }

  const existing = await db.businessUnitMember.findFirst({
    where: { unitId: input.unitId, userId: input.memberUserId },
  });
  if (!existing) {
    return {
      ok: false,
      error: 'That user is not a member of this business unit.',
      code: 'not_found',
    };
  }

  await db.businessUnitMember.delete({ where: { id: (existing as { id: string }).id } });

  await writeAudit({
    userId: input.actorId,
    action: 'business_unit_updated',
    resource: 'business_unit_member',
    resourceId: (existing as { id: string }).id,
    details: { change: 'member_removed', unitId: input.unitId, memberUserId: input.memberUserId },
  });

  return { ok: true, removed: true };
}

export async function listUnitMembers(input: {
  unitId: string;
  userId: string;
  orgId: string | null;
}): Promise<BusinessUnitResult<{ members: Record<string, unknown>[] }>> {
  const ws = requireWorkspaceScope(input.orgId);
  if (!ws.ok) return ws;

  const unit = await loadUnit(input.unitId, input.userId, ws.orgId);
  if (!unit) {
    return { ok: false, error: 'Business unit not found in this workspace.', code: 'not_found' };
  }
  const members = await db.businessUnitMember.findMany({
    where: { unitId: input.unitId },
    orderBy: { createdAt: 'asc' },
  });
  return { ok: true, members: members as Record<string, unknown>[] };
}
