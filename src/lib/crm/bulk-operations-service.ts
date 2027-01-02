// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Bulk Operations Service (NEW-05, issue #211)
//
// Permissioned bulk lead operations with hard batch bounds, per-lead
// tenant guards and HONEST partial-failure reporting: every lead is
// checked individually, and the result lists exactly which ids
// succeeded and which failed with the reason.
//
// Only a small whitelist of fields may be bulk-updated: custom fields,
// tags, owner reassignment and followUpAt. Pipeline stage moves are NOT
// bulk-editable here (stage transitions have their own audited path).
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { setCustomFieldValue } from './custom-field-service';

// ── Bounds & whitelists ─────────────────────────────────────────────

export const BULK_MAX_BATCH = 200;

export const BULK_UPDATE_ALLOWED_KEYS = [
  'customFields',
  'tags',
  'ownerUserId',
  'followUpAt',
] as const;
export type BulkUpdateAllowedKey = (typeof BULK_UPDATE_ALLOWED_KEYS)[number];

export const TAG_MODES = ['replace', 'add', 'remove'] as const;
export type TagMode = (typeof TAG_MODES)[number];

export interface BulkFailure {
  id: string;
  reason: string;
}

export interface BulkResult {
  requested: number;
  succeeded: string[];
  failed: BulkFailure[];
}

// ── Helpers ─────────────────────────────────────────────────────────

export function assertBatchBounds(ids: unknown): { ok: true; ids: string[] } | { ok: false; error: string } {
  if (!Array.isArray(ids)) {
    return { ok: false, error: 'ids must be an array of lead ids.' };
  }
  if (ids.length === 0) {
    return { ok: false, error: 'ids must contain at least one lead id.' };
  }
  if (ids.length > BULK_MAX_BATCH) {
    return {
      ok: false,
      error: `Bulk operations are limited to ${BULK_MAX_BATCH} leads per batch (got ${ids.length}). Split the request into smaller batches.`,
    };
  }
  for (const id of ids) {
    if (typeof id !== 'string' || !id.trim()) {
      return { ok: false, error: 'Every lead id must be a non-empty string.' };
    }
  }
  return { ok: true, ids: ids.map((id) => (id as string).trim()) };
}

function parseLeadTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

function normalizeTagList(raw: unknown): { ok: true; tags: string[] } | { ok: false; error: string } {
  let list: unknown[];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return { ok: false, error: 'tags must be a JSON array of strings.' };
      list = parsed;
    } catch {
      return { ok: false, error: 'tags must be a JSON array of strings.' };
    }
  } else {
    return { ok: false, error: 'tags must be an array of strings (or a JSON array string).' };
  }
  const tags: string[] = [];
  for (const tag of list) {
    if (typeof tag !== 'string' || !tag.trim()) {
      return { ok: false, error: 'Every tag must be a non-empty string.' };
    }
    tags.push(tag.trim());
  }
  return { ok: true, tags };
}

function parseFollowUpAt(raw: unknown): { ok: true; date: Date } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: false, error: 'followUpAt must be an ISO 8601 date string.' };
  const value = typeof raw === 'string' ? raw : String(raw);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return { ok: false, error: 'followUpAt must be an ISO 8601 date string.' };
  }
  return { ok: true, date };
}

// ── bulkUpdateLeads ─────────────────────────────────────────────────

export async function bulkUpdateLeads(params: {
  userId: string;
  ids: unknown;
  payload: Record<string, unknown>;
}): Promise<{ ok: false; error: string } | ({ ok: true } & BulkResult)> {
  if (!params.userId) return { ok: false, error: 'userId is required.' };
  if (!params.payload || typeof params.payload !== 'object') {
    return { ok: false, error: 'payload object is required.' };
  }
  const bounds = assertBatchBounds(params.ids);
  if (!bounds.ok) return { ok: false, error: bounds.error };
  const ids = bounds.ids;

  const unknownKeys = Object.keys(params.payload).filter(
    (key) => !BULK_UPDATE_ALLOWED_KEYS.includes(key as BulkUpdateAllowedKey)
  );
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      error: `Only these fields can be bulk-updated: ${BULK_UPDATE_ALLOWED_KEYS.join(', ')} (got: ${unknownKeys.join(', ')}).`,
    };
  }
  if (Object.keys(params.payload).length === 0) {
    return { ok: false, error: 'payload is empty — nothing to update.' };
  }

  // Owner reassignment target must exist (checked once, before any write).
  let ownerUserId: string | undefined;
  if (params.payload.ownerUserId !== undefined && params.payload.ownerUserId !== null) {
    if (typeof params.payload.ownerUserId !== 'string' || !params.payload.ownerUserId.trim()) {
      return { ok: false, error: 'ownerUserId must be a non-empty string.' };
    }
    ownerUserId = params.payload.ownerUserId.trim();
    const target = await db.user.findFirst({ where: { id: ownerUserId }, select: { id: true } });
    if (!target) {
      return { ok: false, error: 'ownerUserId does not reference an existing user.' };
    }
  }

  let followUpAt: Date | undefined;
  if (params.payload.followUpAt !== undefined) {
    const parsed = parseFollowUpAt(params.payload.followUpAt);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    followUpAt = parsed.date;
  }

  let tags: string[] | undefined;
  if (params.payload.tags !== undefined) {
    const parsed = normalizeTagList(params.payload.tags);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    tags = parsed.tags;
  }

  let customFields: Record<string, unknown> | undefined;
  if (params.payload.customFields !== undefined) {
    if (
      typeof params.payload.customFields !== 'object' ||
      params.payload.customFields === null ||
      Array.isArray(params.payload.customFields)
    ) {
      return { ok: false, error: 'customFields must be an object of {apiName: value}.' };
    }
    customFields = params.payload.customFields as Record<string, unknown>;
  }

  const succeeded: string[] = [];
  const failed: BulkFailure[] = [];

  for (const id of ids) {
    // Per-lead tenant guard: the lead must belong to this user.
    const lead = await db.lead.findFirst({
      where: { id, userId: params.userId },
      select: { id: true, tags: true },
    });
    if (!lead) {
      failed.push({ id, reason: 'Lead not found in your workspace.' });
      continue;
    }
    try {
      // Custom fields FIRST: a validation failure here must not leave
      // direct-field writes half-applied on this lead.
      if (customFields) {
        let customFieldError: string | null = null;
        for (const [apiName, value] of Object.entries(customFields)) {
          const setResult = await setCustomFieldValue({
            userId: params.userId,
            entityType: 'lead',
            entityId: lead.id,
            apiName,
            value,
          });
          if (!setResult.ok) {
            customFieldError = `Custom field "${apiName}": ${setResult.error}`;
            break;
          }
        }
        if (customFieldError) {
          failed.push({ id, reason: customFieldError });
          continue;
        }
      }
      if (tags) {
        await db.lead.update({ where: { id: lead.id }, data: { tags: JSON.stringify(tags) } });
      }
      if (followUpAt || ownerUserId) {
        const data: Record<string, unknown> = {};
        if (followUpAt) data.followUpAt = followUpAt;
        if (ownerUserId) data.userId = ownerUserId;
        await db.lead.update({ where: { id: lead.id }, data });
      }
      succeeded.push(lead.id);
    } catch (error) {
      failed.push({
        id,
        reason: error instanceof Error ? error.message : 'Update failed.',
      });
    }
  }

  return { ok: true, requested: ids.length, succeeded, failed };
}

// ── bulkTagLeads ────────────────────────────────────────────────────

export async function bulkTagLeads(params: {
  userId: string;
  ids: unknown;
  tags: unknown;
  mode?: string;
}): Promise<{ ok: false; error: string } | ({ ok: true } & BulkResult)> {
  if (!params.userId) return { ok: false, error: 'userId is required.' };
  const bounds = assertBatchBounds(params.ids);
  if (!bounds.ok) return { ok: false, error: bounds.error };
  const ids = bounds.ids;

  const parsedTags = normalizeTagList(params.tags);
  if (!parsedTags.ok) return { ok: false, error: parsedTags.error };

  const mode = params.mode ?? 'replace';
  if (!TAG_MODES.includes(mode as TagMode)) {
    return { ok: false, error: `mode must be one of ${TAG_MODES.join(', ')}.` };
  }

  const succeeded: string[] = [];
  const failed: BulkFailure[] = [];

  for (const id of ids) {
    const lead = await db.lead.findFirst({
      where: { id, userId: params.userId },
      select: { id: true, tags: true },
    });
    if (!lead) {
      failed.push({ id, reason: 'Lead not found in your workspace.' });
      continue;
    }
    let next: string[];
    const existing = parseLeadTags(lead.tags);
    if (mode === 'replace') {
      next = parsedTags.tags;
    } else if (mode === 'add') {
      next = [...new Set([...existing, ...parsedTags.tags])];
    } else {
      next = existing.filter((t) => !parsedTags.tags.includes(t));
    }
    await db.lead.update({ where: { id: lead.id }, data: { tags: JSON.stringify(next) } });
    succeeded.push(lead.id);
  }

  return { ok: true, requested: ids.length, succeeded, failed };
}

// ── bulkDeleteLeads ─────────────────────────────────────────────────

export async function bulkDeleteLeads(params: {
  userId: string;
  ids: unknown;
}): Promise<{ ok: false; error: string } | ({ ok: true } & BulkResult)> {
  if (!params.userId) return { ok: false, error: 'userId is required.' };
  const bounds = assertBatchBounds(params.ids);
  if (!bounds.ok) return { ok: false, error: bounds.error };
  const ids = bounds.ids;

  const succeeded: string[] = [];
  const failed: BulkFailure[] = [];

  for (const id of ids) {
    // Per-lead ownership check: never delete across tenants.
    const lead = await db.lead.findFirst({
      where: { id, userId: params.userId },
      select: { id: true },
    });
    if (!lead) {
      failed.push({ id, reason: 'Lead not found in your workspace.' });
      continue;
    }
    try {
      await db.lead.delete({ where: { id: lead.id } });
      succeeded.push(lead.id);
    } catch (error) {
      failed.push({
        id,
        reason: error instanceof Error ? error.message : 'Delete failed.',
      });
    }
  }

  return { ok: true, requested: ids.length, succeeded, failed };
}
