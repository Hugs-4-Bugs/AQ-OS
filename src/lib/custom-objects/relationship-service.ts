// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Custom Object Relationship Service (NEW-11, issue #254)
//
// S1: custom-object relationships (links + link values).
//
// DDL (create/update/delete link) is OWNER/ADMIN-ONLY — a member or
// viewer gets an honest forbidden, and cross-tenant ids resolve to
// not_found (existence is never leaked).
//
// Honesty rules enforced here:
// - v1 links are custom_object → custom_object ONLY. Linking to a core
//   model (lead/company/deal/…) is specified but NOT yet approved —
//   the request is rejected as a pending product-owner decision.
// - Link apiName is stable: it follows the object apiName rules
//   (regex + core-model reserved words) and must be unique per object.
// - apiName, cardinality and relatedObjectId are IMMUTABLE once link
//   values exist (they would silently re-point stored junction rows);
//   without values they may still be corrected.
// - one_to_many means ONE parent record per related record per link:
//   a clash is refused with the existing record id named.
// - Attaching the exact same value is idempotent (alreadyAttached).
// - listRelatedRecords is a DIRECT (1-hop) traversal only — the depth
//   cap is surfaced in the response, multi-hop is not implemented.
// - Object-archive / record-delete apply the link's onDeletePolicy:
//   block refuses (naming what is attached), detach removes values
//   (one audit event with the count), cascade_archive archives the
//   RELATED object and keeps the values.
//
// Record-write rule (copied from F1/record-service): members may only
// attach/detach values on records they created; owners/admins on any
// record; viewers are read-only.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import {
  OBJECT_API_NAME_REGEX,
  RESERVED_OBJECT_API_NAMES,
  type WorkspaceActor,
  type WorkspaceScope,
} from '@/lib/custom-objects/custom-object-service';

// ── Vocabulary ──────────────────────────────────────────────────────

export const LINK_CARDINALITIES = ['one_to_many', 'many_to_many'] as const;
export type LinkCardinality = (typeof LINK_CARDINALITIES)[number];

export const LINK_ON_DELETE_POLICIES = ['detach', 'block', 'cascade_archive'] as const;
export type LinkOnDeletePolicy = (typeof LINK_ON_DELETE_POLICIES)[number];

/** v1 vocabulary — links may only point at other custom objects. */
export const LINK_RELATED_OBJECT_TYPES = ['custom_object'] as const;
export type LinkRelatedObjectType = (typeof LINK_RELATED_OBJECT_TYPES)[number];

/** listRelatedRecords is bounded to a single page of direct links. */
export const MAX_RELATED_RECORDS = 100;

/**
 * The traversal contract surfaced on every listRelatedRecords response:
 * v1 returns direct links only; deeper traversal is not implemented
 * (and is never silently faked).
 */
export const RELATED_RECORDS_TRAVERSAL = {
  maxDepth: 1,
  note: 'v1 returns direct links only; multi-hop traversal is not implemented',
} as const;

export type LinkResultCode =
  | 'validation'
  | 'not_found'
  | 'conflict'
  | 'forbidden'
  | 'invalid_input'
  | 'too_large';

export type LinkResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: LinkResultCode };

// ── Types ───────────────────────────────────────────────────────────

/** Row shape of prisma CustomObjectLink (kept local for mock-free typing). */
interface LinkRow {
  id: string;
  objectId: string;
  relatedObjectType: string;
  relatedObjectId: string;
  apiName: string;
  label: string;
  cardinality: string;
  onDeletePolicy: string;
  description: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

interface ObjectRow {
  id: string;
  userId: string;
  orgId: string | null;
  apiName: string;
  label: string;
  isActive: boolean;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface RecordRow {
  id: string;
  objectId: string;
  userId: string;
  orgId: string | null;
  dataValues: string;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateLinkInput {
  objectId: string;
  apiName: string;
  label: string;
  relatedObjectId: string;
  /** v1: 'custom_object' only — core-model links are a pending product-owner decision. */
  relatedObjectType?: string;
  cardinality: string;
  onDeletePolicy?: string;
  description?: string | null;
}

export interface UpdateLinkInput {
  /** When provided, the link must belong to this object (REST path check). */
  objectId?: string;
  linkId: string;
  label?: string;
  description?: string | null;
  onDeletePolicy?: string;
  /** Immutable while link values exist. */
  apiName?: string;
  cardinality?: string;
  relatedObjectId?: string;
  /** Never updatable — included so we can reject it honestly. */
  relatedObjectType?: string;
}

export interface LinkValueInput {
  objectId?: string;
  linkId: string;
  recordId: string;
  relatedRecordId: string;
}

export interface ListRelatedRecordsInput {
  objectId?: string;
  linkId: string;
  recordId: string;
}

export type RelatedRecordDirection = 'parent' | 'related';

// ── Helpers ──────────────────────────────────────────────────────────

function isAdminRole(role: string): boolean {
  return role === 'owner' || role === 'admin';
}

/**
 * Record/link-value scope filter: org scope → orgId, personal scope →
 * userId (same shape as record-service.recordScope).
 */
function recordScope(scope: WorkspaceScope): { orgId: string } | { userId: string } {
  return scope.orgId ? { orgId: scope.orgId } : { userId: scope.userId };
}

/** Best-effort audit write (house convention: failures never block). */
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
    // Best-effort audit — same convention as the CRM routes.
  }
}

/** Tenant-scoped object lookup. The scope filter is always applied. */
async function loadScopedObject(params: {
  objectId: string;
  scope: WorkspaceScope;
}): Promise<ObjectRow | null> {
  const object = await db.customObject.findFirst({
    where: {
      id: params.objectId,
      userId: params.scope.userId,
      orgId: params.scope.orgId,
    },
  });
  return (object as ObjectRow | null) ?? null;
}

/**
 * Resolve a link within the caller's scope. A cross-tenant link id (or
 * a link whose parent object is not in this workspace) is not_found —
 * existence is never leaked.
 */
async function loadScopedLink(params: {
  linkId: string;
  scope: WorkspaceScope;
  objectId?: string;
}): Promise<LinkResult<{ link: LinkRow; object: ObjectRow }>> {
  const link = (await db.customObjectLink.findFirst({
    where: { id: params.linkId },
  })) as LinkRow | null;
  if (!link) {
    return { ok: false, error: 'Link not found.', code: 'not_found' };
  }
  if (params.objectId && link.objectId !== params.objectId) {
    return { ok: false, error: 'Link not found for this object.', code: 'not_found' };
  }
  const object = await loadScopedObject({ objectId: link.objectId, scope: params.scope });
  if (!object) {
    return { ok: false, error: 'Link not found in this workspace.', code: 'not_found' };
  }
  return { ok: true, link, object };
}

function validateLinkApiName(
  apiName: string
): { ok: true; apiName: string } | { ok: false; error: string } {
  const trimmed = (apiName ?? '').trim();
  if (!OBJECT_API_NAME_REGEX.test(trimmed)) {
    return {
      ok: false,
      error: 'Link apiName must match ^[a-z][a-z0-9_]{1,39}$ (lowercase letter first, then letters/digits/underscore, 2-40 chars).',
    };
  }
  if ((RESERVED_OBJECT_API_NAMES as readonly string[]).includes(trimmed)) {
    return {
      ok: false,
      error: `apiName "${trimmed}" is reserved by a core CRM model. Choose a different key.`,
    };
  }
  return { ok: true, apiName: trimmed };
}

/** F1 record-write rule (copied from record-service): members write own records only. */
function assertLinkValuePermission(
  record: RecordRow,
  actor: WorkspaceActor
): { ok: true } | { ok: false; error: string; code: 'forbidden' } {
  if (actor.actorRole === 'viewer') {
    return {
      ok: false,
      error: 'Viewers have read-only access to custom object records and links.',
      code: 'forbidden',
    };
  }
  if (!isAdminRole(actor.actorRole)) {
    const isCreator = record.createdBy === actor.actorId || record.userId === actor.actorId;
    if (!isCreator) {
      return {
        ok: false,
        error: 'Members can only modify records they created. This record belongs to another member.',
        code: 'forbidden',
      };
    }
  }
  return { ok: true };
}

function parseDataValues(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Prisma deleteMany returns { count } — tolerate plain numbers in tests too. */
function extractDeletedCount(result: unknown, fallback: number): number {
  if (typeof result === 'number') return result;
  if (result && typeof result === 'object' && typeof (result as { count?: unknown }).count === 'number') {
    return (result as { count: number }).count;
  }
  return fallback;
}

// ── Link DDL (owner/admin only) ─────────────────────────────────────

export async function createLink(
  actor: WorkspaceActor,
  input: CreateLinkInput
): Promise<LinkResult<{ link: Record<string, unknown> }>> {
  if (!isAdminRole(actor.actorRole)) {
    return {
      ok: false,
      error: 'Custom object links can only be managed by workspace owners and admins.',
      code: 'forbidden',
    };
  }

  const object = await loadScopedObject({ objectId: input.objectId, scope: actor.scope });
  if (!object) {
    return { ok: false, error: 'Custom object not found in this workspace.', code: 'not_found' };
  }
  if (!object.isActive) {
    return {
      ok: false,
      error: `Object "${object.apiName}" is archived and read-only.`,
      code: 'validation',
    };
  }

  // v1 vocabulary gate — core-model links are specified but not approved.
  const relatedObjectType = (input.relatedObjectType ?? 'custom_object').trim() || 'custom_object';
  if (!LINK_RELATED_OBJECT_TYPES.includes(relatedObjectType as LinkRelatedObjectType)) {
    return {
      ok: false,
      error: `Linking to relatedObjectType "${relatedObjectType}" is not available in v1 — core-model links are a pending product-owner decision. Only relatedObjectType "custom_object" is supported.`,
      code: 'validation',
    };
  }

  const relatedObject = await loadScopedObject({
    objectId: input.relatedObjectId,
    scope: actor.scope,
  });
  if (!relatedObject) {
    return {
      ok: false,
      error: 'Related custom object not found in this workspace.',
      code: 'not_found',
    };
  }
  if (!relatedObject.isActive) {
    return {
      ok: false,
      error: `Object "${relatedObject.apiName}" is archived and read-only.`,
      code: 'validation',
    };
  }
  if (input.objectId === input.relatedObjectId) {
    return {
      ok: false,
      error: 'An object cannot link to itself. Pick two different objects.',
      code: 'validation',
    };
  }

  const label = (input.label ?? '').trim();
  if (!label) {
    return { ok: false, error: 'Link label is required.', code: 'validation' };
  }

  const apiName = validateLinkApiName(input.apiName ?? '');
  if (!apiName.ok) return { ok: false, error: apiName.error, code: 'validation' };

  if (!LINK_CARDINALITIES.includes(input.cardinality as LinkCardinality)) {
    return {
      ok: false,
      error: `cardinality must be one of ${LINK_CARDINALITIES.join(', ')}.`,
      code: 'validation',
    };
  }
  const onDeletePolicy = input.onDeletePolicy ?? 'detach';
  if (!LINK_ON_DELETE_POLICIES.includes(onDeletePolicy as LinkOnDeletePolicy)) {
    return {
      ok: false,
      error: `onDeletePolicy must be one of ${LINK_ON_DELETE_POLICIES.join(', ')}.`,
      code: 'validation',
    };
  }

  const existing = await db.customObjectLink.findFirst({
    where: { objectId: object.id, apiName: apiName.apiName },
    select: { id: true },
  });
  if (existing) {
    return {
      ok: false,
      error: `A link with apiName "${apiName.apiName}" already exists on this object.`,
      code: 'conflict',
    };
  }

  const link = await db.customObjectLink.create({
    data: {
      objectId: object.id,
      relatedObjectType,
      relatedObjectId: relatedObject.id,
      apiName: apiName.apiName,
      label,
      cardinality: input.cardinality,
      onDeletePolicy,
      description: (input.description ?? '').trim() || null,
      createdBy: actor.actorId,
    },
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'custom_object_link_created',
    resource: 'custom_object_link',
    resourceId: (link as { id: string }).id,
    details: {
      orgId: actor.scope.orgId,
      objectId: object.id,
      objectApiName: object.apiName,
      relatedObjectId: relatedObject.id,
      relatedObjectApiName: relatedObject.apiName,
      apiName: apiName.apiName,
      cardinality: input.cardinality,
      onDeletePolicy,
    },
  });

  return { ok: true, link: link as Record<string, unknown> };
}

export async function updateLink(
  actor: WorkspaceActor,
  input: UpdateLinkInput
): Promise<LinkResult<{ link: Record<string, unknown> }>> {
  if (!isAdminRole(actor.actorRole)) {
    return {
      ok: false,
      error: 'Custom object links can only be managed by workspace owners and admins.',
      code: 'forbidden',
    };
  }

  const loaded = await loadScopedLink({
    linkId: input.linkId,
    scope: actor.scope,
    objectId: input.objectId,
  });
  if (!loaded.ok) return loaded;
  const { link, object } = loaded;

  if (input.relatedObjectType !== undefined && input.relatedObjectType !== link.relatedObjectType) {
    return {
      ok: false,
      error: 'relatedObjectType is immutable — recreate the link to change what it points at.',
      code: 'validation',
    };
  }

  const wantsApiName = input.apiName !== undefined && input.apiName !== link.apiName;
  const wantsCardinality =
    input.cardinality !== undefined && input.cardinality !== link.cardinality;
  const wantsRelatedObject =
    input.relatedObjectId !== undefined && input.relatedObjectId !== link.relatedObjectId;
  const structural = wantsApiName || wantsCardinality || wantsRelatedObject;

  const data: Record<string, unknown> = {};

  if (structural) {
    // apiName, cardinality and relatedObjectId are immutable once any
    // link value exists — changing them would silently re-point the
    // stored junction rows.
    const hasValues = await db.customObjectLinkValue.findFirst({
      where: { linkId: link.id },
      select: { id: true },
    });
    if (hasValues) {
      return {
        ok: false,
        error: 'apiName, cardinality and relatedObjectId are immutable while link values exist. Detach the values (or delete the link) first.',
        code: 'validation',
      };
    }

    if (wantsApiName) {
      const apiName = validateLinkApiName(input.apiName ?? '');
      if (!apiName.ok) return { ok: false, error: apiName.error, code: 'validation' };
      if (apiName.apiName !== link.apiName) {
        const clash = await db.customObjectLink.findFirst({
          where: { objectId: link.objectId, apiName: apiName.apiName },
          select: { id: true },
        });
        if (clash && (clash as { id: string }).id !== link.id) {
          return {
            ok: false,
            error: `A link with apiName "${apiName.apiName}" already exists on this object.`,
            code: 'conflict',
          };
        }
        data.apiName = apiName.apiName;
      }
    }
    if (wantsCardinality) {
      if (!LINK_CARDINALITIES.includes(input.cardinality as LinkCardinality)) {
        return {
          ok: false,
          error: `cardinality must be one of ${LINK_CARDINALITIES.join(', ')}.`,
          code: 'validation',
        };
      }
      data.cardinality = input.cardinality;
    }
    if (wantsRelatedObject) {
      const relatedObject = await loadScopedObject({
        objectId: input.relatedObjectId as string,
        scope: actor.scope,
      });
      if (!relatedObject) {
        return {
          ok: false,
          error: 'Related custom object not found in this workspace.',
          code: 'not_found',
        };
      }
      if (!relatedObject.isActive) {
        return {
          ok: false,
          error: `Object "${relatedObject.apiName}" is archived and read-only.`,
          code: 'validation',
        };
      }
      if (relatedObject.id === link.objectId) {
        return {
          ok: false,
          error: 'An object cannot link to itself. Pick two different objects.',
          code: 'validation',
        };
      }
      data.relatedObjectId = relatedObject.id;
    }
  }

  if (input.label !== undefined) {
    const label = input.label.trim();
    if (!label) {
      return { ok: false, error: 'Link label cannot be empty.', code: 'validation' };
    }
    data.label = label;
  }
  if (input.description !== undefined) {
    data.description = (input.description ?? '').trim() || null;
  }
  if (input.onDeletePolicy !== undefined) {
    if (!LINK_ON_DELETE_POLICIES.includes(input.onDeletePolicy as LinkOnDeletePolicy)) {
      return {
        ok: false,
        error: `onDeletePolicy must be one of ${LINK_ON_DELETE_POLICIES.join(', ')}.`,
        code: 'validation',
      };
    }
    data.onDeletePolicy = input.onDeletePolicy;
  }

  if (Object.keys(data).length === 0) {
    return { ok: false, error: 'Nothing to update.', code: 'validation' };
  }

  const updated = await db.customObjectLink.update({
    where: { id: link.id },
    data,
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'custom_object_link_updated',
    resource: 'custom_object_link',
    resourceId: link.id,
    details: {
      orgId: actor.scope.orgId,
      objectId: object.id,
      objectApiName: object.apiName,
      apiName: link.apiName,
      changed: Object.keys(data),
    },
  });

  return { ok: true, link: updated as Record<string, unknown> };
}

export async function deleteLink(
  actor: WorkspaceActor,
  input: { objectId?: string; linkId: string }
): Promise<LinkResult<{ deleted: true; detachedValueCount: number }>> {
  if (!isAdminRole(actor.actorRole)) {
    return {
      ok: false,
      error: 'Custom object links can only be managed by workspace owners and admins.',
      code: 'forbidden',
    };
  }

  const loaded = await loadScopedLink({
    linkId: input.linkId,
    scope: actor.scope,
    objectId: input.objectId,
  });
  if (!loaded.ok) return loaded;
  const { link, object } = loaded;

  // Detach semantics: the link and ALL its values are removed.
  const valueCount = await db.customObjectLinkValue.count({
    where: { linkId: link.id, ...recordScope(actor.scope) },
  });
  if (valueCount > 0) {
    await db.customObjectLinkValue.deleteMany({
      where: { linkId: link.id, ...recordScope(actor.scope) },
    });
  }
  await db.customObjectLink.delete({ where: { id: link.id } });

  await writeAudit({
    userId: actor.actorId,
    action: 'custom_object_link_deleted',
    resource: 'custom_object_link',
    resourceId: link.id,
    details: {
      orgId: actor.scope.orgId,
      objectId: object.id,
      objectApiName: object.apiName,
      apiName: link.apiName,
      deletedValueCount: valueCount,
    },
  });

  return { ok: true, deleted: true, detachedValueCount: valueCount };
}

// ── Link reads (all workspace roles) ────────────────────────────────

export async function getLink(
  actor: WorkspaceActor,
  input: { objectId?: string; linkId: string }
): Promise<LinkResult<{ link: Record<string, unknown> }>> {
  const loaded = await loadScopedLink({
    linkId: input.linkId,
    scope: actor.scope,
    objectId: input.objectId,
  });
  if (!loaded.ok) return loaded;
  return { ok: true, link: loaded.link as unknown as Record<string, unknown> };
}

/**
 * List links in BOTH directions for an object: links where the object
 * is the parent (objectId) and links where it is the related side
 * (relatedObjectId). Readable by every workspace role.
 */
export async function listLinks(
  actor: WorkspaceActor,
  objectId: string
): Promise<LinkResult<{ links: Array<Record<string, unknown> & { direction: RelatedRecordDirection }> }>> {
  const object = await loadScopedObject({ objectId, scope: actor.scope });
  if (!object) {
    return { ok: false, error: 'Custom object not found in this workspace.', code: 'not_found' };
  }

  const rows = (await db.customObjectLink.findMany({
    where: { OR: [{ objectId: object.id }, { relatedObjectId: object.id }] },
    orderBy: { createdAt: 'asc' },
  })) as LinkRow[];

  // For incoming links (object is the related side) the PARENT object
  // must also live in this workspace — a foreign parent is never shown.
  const incomingParentIds = [
    ...new Set(
      rows.filter((l) => l.relatedObjectId === object.id && l.objectId !== object.id).map((l) => l.objectId)
    ),
  ];
  let visibleParentIds = new Set<string>();
  if (incomingParentIds.length > 0) {
    const parents = (await db.customObject.findMany({
      where: { id: { in: incomingParentIds }, userId: actor.scope.userId, orgId: actor.scope.orgId },
      select: { id: true },
    })) as Array<{ id: string }>;
    visibleParentIds = new Set(parents.map((p) => p.id));
  }

  const links = rows
    .filter((l) => l.objectId === object.id || visibleParentIds.has(l.objectId))
    .map((l) => ({
      ...(l as unknown as Record<string, unknown>),
      direction: (l.objectId === object.id ? 'parent' : 'related') as RelatedRecordDirection,
    }));

  return { ok: true, links };
}

// ── Link values (record-write rule) ─────────────────────────────────

export async function attachLinkValue(
  actor: WorkspaceActor,
  input: LinkValueInput
): Promise<LinkResult<{ value: Record<string, unknown>; alreadyAttached: boolean }>> {
  const loaded = await loadScopedLink({
    linkId: input.linkId,
    scope: actor.scope,
    objectId: input.objectId,
  });
  if (!loaded.ok) return loaded;
  const { link, object } = loaded;

  // Both objects must be active — archived objects are read-only.
  if (!object.isActive) {
    return {
      ok: false,
      error: `Object "${object.apiName}" is archived and read-only.`,
      code: 'validation',
    };
  }
  const relatedObject = await loadScopedObject({
    objectId: link.relatedObjectId,
    scope: actor.scope,
  });
  if (!relatedObject) {
    return {
      ok: false,
      error: 'The related object of this link no longer exists in this workspace.',
      code: 'not_found',
    };
  }
  if (!relatedObject.isActive) {
    return {
      ok: false,
      error: `Object "${relatedObject.apiName}" is archived and read-only.`,
      code: 'validation',
    };
  }

  // BOTH records must exist, in scope, and belong to the link's objects.
  // A cross-tenant record id simply does not resolve (not_found).
  const record = (await db.customObjectRecord.findFirst({
    where: {
      id: input.recordId,
      objectId: link.objectId,
      ...recordScope(actor.scope),
    },
  })) as RecordRow | null;
  if (!record) {
    return { ok: false, error: 'Record not found for this object.', code: 'not_found' };
  }
  const relatedRecord = (await db.customObjectRecord.findFirst({
    where: {
      id: input.relatedRecordId,
      objectId: link.relatedObjectId,
      ...recordScope(actor.scope),
    },
  })) as RecordRow | null;
  if (!relatedRecord) {
    return {
      ok: false,
      error: 'Related record not found for the linked object.',
      code: 'not_found',
    };
  }

  // F1 record-write rule: members may attach values only on records
  // they created; owners/admins on any record; viewers read-only.
  const permission = assertLinkValuePermission(record, actor);
  if (!permission.ok) return permission;

  // Idempotent attach of the exact same value.
  const existing = (await db.customObjectLinkValue.findFirst({
    where: {
      linkId: link.id,
      recordId: record.id,
      relatedRecordId: relatedRecord.id,
    },
  })) as Record<string, unknown> | null;
  if (existing) {
    return { ok: true, value: existing, alreadyAttached: true };
  }

  // one_to_many: a related record may be attached to at most ONE record
  // per link — the clash names the existing record honestly.
  if (link.cardinality === 'one_to_many') {
    const clash = (await db.customObjectLinkValue.findFirst({
      where: { linkId: link.id, relatedRecordId: relatedRecord.id },
    })) as { recordId: string } | null;
    if (clash) {
      return {
        ok: false,
        error: `Link "${link.apiName}" is one-to-many: related record "${relatedRecord.id}" is already attached to record "${clash.recordId}". Detach it first.`,
        code: 'conflict',
      };
    }
  }

  let value: Record<string, unknown>;
  try {
    value = (await db.customObjectLinkValue.create({
      data: {
        linkId: link.id,
        recordId: record.id,
        relatedRecordId: relatedRecord.id,
        userId: actor.actorId,
        orgId: actor.scope.orgId,
        createdBy: actor.actorId,
      },
    })) as Record<string, unknown>;
  } catch (err) {
    // Unique-constraint races (duplicate or one-to-many) map to conflict.
    if ((err as { code?: string }).code === 'P2002') {
      return {
        ok: false,
        error: 'This link value already exists or violates the one-to-many rule of the link.',
        code: 'conflict',
      };
    }
    throw err;
  }

  await writeAudit({
    userId: actor.actorId,
    action: 'custom_object_link_value_attached',
    resource: 'custom_object_link_value',
    resourceId: value.id as string,
    details: {
      orgId: actor.scope.orgId,
      linkId: link.id,
      linkApiName: link.apiName,
      recordId: record.id,
      relatedRecordId: relatedRecord.id,
      cardinality: link.cardinality,
    },
  });

  return { ok: true, value, alreadyAttached: false };
}

export async function detachLinkValue(
  actor: WorkspaceActor,
  input: LinkValueInput
): Promise<LinkResult<{ detached: true }>> {
  const loaded = await loadScopedLink({
    linkId: input.linkId,
    scope: actor.scope,
    objectId: input.objectId,
  });
  if (!loaded.ok) return loaded;
  const { link } = loaded;

  const record = (await db.customObjectRecord.findFirst({
    where: {
      id: input.recordId,
      objectId: link.objectId,
      ...recordScope(actor.scope),
    },
  })) as RecordRow | null;
  if (!record) {
    return { ok: false, error: 'Record not found for this object.', code: 'not_found' };
  }

  // Same permission rule as attach (F1): members detach only on their
  // own records. Detach stays possible on archived objects — it is the
  // sanctioned cleanup operation (the detach policy itself relies on it).
  const permission = assertLinkValuePermission(record, actor);
  if (!permission.ok) return permission;

  const existing = (await db.customObjectLinkValue.findFirst({
    where: {
      linkId: link.id,
      recordId: record.id,
      relatedRecordId: input.relatedRecordId,
    },
  })) as { id: string } | null;
  if (!existing) {
    return { ok: false, error: 'This link value does not exist.', code: 'not_found' };
  }

  await db.customObjectLinkValue.delete({ where: { id: existing.id } });

  await writeAudit({
    userId: actor.actorId,
    action: 'custom_object_link_value_detached',
    resource: 'custom_object_link_value',
    resourceId: existing.id,
    details: {
      orgId: actor.scope.orgId,
      linkId: link.id,
      linkApiName: link.apiName,
      recordId: record.id,
      relatedRecordId: input.relatedRecordId,
    },
  });

  return { ok: true, detached: true };
}

/**
 * DIRECT (1-hop) related records for one record via one link. The
 * response carries the traversal contract: maxDepth 1, multi-hop is not
 * implemented. Bounded to MAX_RELATED_RECORDS rows (total is reported
 * honestly).
 */
export async function listRelatedRecords(
  actor: WorkspaceActor,
  input: ListRelatedRecordsInput
): Promise<
  LinkResult<{
    records: Array<Record<string, unknown>>;
    total: number;
    traversal: { maxDepth: number; note: string };
  }>
> {
  const loaded = await loadScopedLink({
    linkId: input.linkId,
    scope: actor.scope,
    objectId: input.objectId,
  });
  if (!loaded.ok) return loaded;
  const { link } = loaded;

  const record = (await db.customObjectRecord.findFirst({
    where: {
      id: input.recordId,
      objectId: link.objectId,
      ...recordScope(actor.scope),
    },
  })) as RecordRow | null;
  if (!record) {
    return { ok: false, error: 'Record not found for this object.', code: 'not_found' };
  }

  // 1-hop: values where the record is the parent side OR the related
  // side of the link.
  const valuesWhere = {
    linkId: link.id,
    ...recordScope(actor.scope),
    OR: [{ recordId: record.id }, { relatedRecordId: record.id }],
  };
  const values = (await db.customObjectLinkValue.findMany({
    where: valuesWhere,
    orderBy: { createdAt: 'asc' },
    take: MAX_RELATED_RECORDS,
  })) as Array<{ id: string; recordId: string; relatedRecordId: string }>;
  const total = await db.customObjectLinkValue.count({ where: valuesWhere });

  // Resolve the other side of every value, deduped, in value order.
  const seen = new Set<string>();
  const ordered: Array<{ linkValueId: string; recordId: string; objectId: string }> = [];
  for (const value of values) {
    const isParentSide = value.recordId === record.id;
    const otherId = isParentSide ? value.relatedRecordId : value.recordId;
    if (seen.has(otherId)) continue;
    seen.add(otherId);
    ordered.push({
      linkValueId: value.id,
      recordId: otherId,
      objectId: isParentSide ? link.relatedObjectId : link.objectId,
    });
  }

  const records: Array<Record<string, unknown>> = [];
  if (ordered.length > 0) {
    const rows = (await db.customObjectRecord.findMany({
      where: {
        id: { in: ordered.map((o) => o.recordId) },
        OR: [{ objectId: link.objectId }, { objectId: link.relatedObjectId }],
        ...recordScope(actor.scope),
      },
    })) as RecordRow[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const entry of ordered) {
      const row = byId.get(entry.recordId);
      if (!row) continue; // out-of-scope rows never resolve
      records.push({
        ...(row as unknown as Record<string, unknown>),
        dataValues: parseDataValues(row.dataValues),
        linkValueId: entry.linkValueId,
      });
    }
  }

  return {
    ok: true,
    records,
    total,
    traversal: RELATED_RECORDS_TRAVERSAL,
  };
}

// ── On-delete policies (exported for B2 / later waves) ─────────────

/**
 * Apply every link's onDeletePolicy when the PARENT object of the link
 * is being archived. For every link where the object is parent:
 * - block          → refuse while link values exist (conflict, naming
 *                    the count and the first 5 child record ids);
 * - detach         → delete the values (ONE audit event with the count);
 * - cascade_archive→ archive the RELATED object (isActive=false +
 *                    audit custom_object_archived) and KEEP the values.
 *
 * Without force, any link that still holds values is refused with an
 * honest preview of what the policy WOULD do (block is refused with or
 * without force while values exist).
 */
export async function enforceLinkPolicyOnObjectArchive(
  objectId: string,
  opts: { scope: WorkspaceScope; actorId: string; force: boolean }
): Promise<LinkResult<{ detachedValueCount: number; archivedObjectIds: string[] }>> {
  const object = await loadScopedObject({ objectId, scope: opts.scope });
  if (!object) {
    return { ok: false, error: 'Custom object not found in this workspace.', code: 'not_found' };
  }

  const links = (await db.customObjectLink.findMany({
    where: { objectId: object.id },
  })) as LinkRow[];
  if (links.length === 0) {
    return { ok: true, detachedValueCount: 0, archivedObjectIds: [] };
  }

  const valuesWhere = (linkId: string) => ({
    linkId,
    ...recordScope(opts.scope),
  });

  // Pass 1 — block links are a hard refusal while values exist.
  for (const link of links) {
    if (link.onDeletePolicy !== 'block') continue;
    const count = await db.customObjectLinkValue.count({ where: valuesWhere(link.id) });
    if (count === 0) continue;
    const rows = (await db.customObjectLinkValue.findMany({
      where: valuesWhere(link.id),
      take: 5,
      orderBy: { createdAt: 'asc' },
    })) as Array<{ relatedRecordId: string }>;
    const childIds = rows.map((r) => r.relatedRecordId);
    return {
      ok: false,
      error: `Link "${link.apiName}" has onDeletePolicy "block" and ${count} link value(s) still attach this object's records to related records (first child record ids: ${childIds.join(', ')}). Detach those values before archiving this object.`,
      code: 'conflict',
    };
  }

  // Pass 2 — without force, refuse honestly instead of applying the
  // destructive policies silently.
  if (!opts.force) {
    for (const link of links) {
      if (link.onDeletePolicy === 'block') continue;
      const count = await db.customObjectLinkValue.count({ where: valuesWhere(link.id) });
      if (count === 0) continue;
      const effect =
        link.onDeletePolicy === 'detach'
          ? 'detach will DELETE those link values'
          : 'cascade_archive will ARCHIVE the related object';
      return {
        ok: false,
        error: `Link "${link.apiName}" still has ${count} link value(s). Pass force=true to apply its onDeletePolicy "${link.onDeletePolicy}" (${effect}).`,
        code: 'conflict',
      };
    }
  }

  // Pass 3 — apply the policies.
  let detachedValueCount = 0;
  const detachedLinkApiNames: string[] = [];
  const archivedObjectIds: string[] = [];

  for (const link of links) {
    const count = await db.customObjectLinkValue.count({ where: valuesWhere(link.id) });
    if (count === 0) continue;

    if (link.onDeletePolicy === 'detach') {
      const deleted = await db.customObjectLinkValue.deleteMany({
        where: valuesWhere(link.id),
      });
      detachedValueCount += extractDeletedCount(deleted, count);
      detachedLinkApiNames.push(link.apiName);
      continue;
    }

    if (link.onDeletePolicy === 'cascade_archive') {
      const relatedObject = await loadScopedObject({
        objectId: link.relatedObjectId,
        scope: opts.scope,
      });
      if (!relatedObject) continue; // already gone — nothing to cascade onto
      if (relatedObject.isActive) {
        await db.customObject.update({
          where: { id: relatedObject.id },
          data: { isActive: false },
        });
      }
      archivedObjectIds.push(relatedObject.id);
      await writeAudit({
        userId: opts.actorId,
        action: 'custom_object_archived',
        resource: 'custom_object',
        resourceId: relatedObject.id,
        details: {
          orgId: opts.scope.orgId,
          apiName: relatedObject.apiName,
          reason: 'link_cascade_archive',
          parentObjectId: object.id,
          parentApiName: object.apiName,
          linkApiName: link.apiName,
        },
      });
    }
  }

  if (detachedValueCount > 0) {
    // ONE audit event with the total count (house rule for bulk detach).
    await writeAudit({
      userId: opts.actorId,
      action: 'custom_object_link_value_detached',
      resource: 'custom_object_link_value',
      resourceId: object.id,
      details: {
        orgId: opts.scope.orgId,
        reason: 'object_archive_policy',
        objectId: object.id,
        objectApiName: object.apiName,
        linkApiNames: detachedLinkApiNames,
        count: detachedValueCount,
      },
    });
  }

  return { ok: true, detachedValueCount, archivedObjectIds };
}

/**
 * Apply every link's onDeletePolicy when a RECORD is being deleted.
 * block → refuse while values attach to this record (conflict, naming
 * the link apiNames); every other policy → detach the values (both
 * sides) and audit ONE event with the count.
 */
export async function enforceLinkPolicyOnRecordDelete(
  recordId: string,
  scope: WorkspaceScope,
  actorId: string
): Promise<LinkResult<{ detachedValueCount: number }>> {
  const where = {
    ...recordScope(scope),
    OR: [{ recordId }, { relatedRecordId: recordId }],
  };
  const values = (await db.customObjectLinkValue.findMany({
    where,
  })) as Array<{ linkId: string }>;
  if (values.length === 0) {
    return { ok: true, detachedValueCount: 0 };
  }

  const linkIds = [...new Set(values.map((v) => v.linkId))];
  const links = (await db.customObjectLink.findMany({
    where: { id: { in: linkIds } },
  })) as LinkRow[];
  const blocking = links.filter((l) => l.onDeletePolicy === 'block');
  if (blocking.length > 0) {
    return {
      ok: false,
      error: `This record is attached via ${blocking.length} link(s) with onDeletePolicy "block" (${blocking.map((l) => l.apiName).join(', ')}). Detach those link values before deleting the record.`,
      code: 'conflict',
    };
  }

  const deleted = await db.customObjectLinkValue.deleteMany({ where });
  const detachedValueCount = extractDeletedCount(deleted, values.length);

  await writeAudit({
    userId: actorId,
    action: 'custom_object_link_value_detached',
    resource: 'custom_object_link_value',
    resourceId: recordId,
    details: {
      orgId: scope.orgId,
      reason: 'record_delete_policy',
      recordId,
      linkApiNames: links.map((l) => l.apiName),
      count: detachedValueCount,
    },
  });

  return { ok: true, detachedValueCount };
}
