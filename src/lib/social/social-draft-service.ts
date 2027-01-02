// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Social Draft Library Service (NEW-03)
//
// HONEST SCOPE: LinkedIn and Instagram outreach in AcquisitionOS is
// DRAFT-ONLY. There is NO automated publishing — the platforms' API
// access for outreach is not authorized/available, so this module
// implements exactly the honest workflow the requirements allow:
// create → edit (revision history) → submit for HUMAN approval →
// approve/reject → mark handed off (the user copies the approved
// content and acts on the platform manually).
//
// Platform-specific formatting rules (character limits) are enforced
// on create and every edit. No external side effect is possible
// anywhere in this module.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ── Platform vocabulary & limits ─────────────────────────────────────

export const SOCIAL_PLATFORMS = ['linkedin', 'instagram'] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

export const SOCIAL_CONTENT_TYPES = ['connection_note', 'direct_message', 'follow_up'] as const;
export type SocialContentType = (typeof SOCIAL_CONTENT_TYPES)[number];

export interface PlatformLimit {
  /** Hard character limit enforced by the platform. */
  maxChars: number;
  /** Practical guideline (warn above this). */
  recommendedMaxChars: number;
}

/**
 * Documented platform limits. Sources: LinkedIn connection notes are
 * capped at 300 characters; LinkedIn DMs at ~8,000; Instagram DMs at
 * ~1,000 characters. These are hard limits — content beyond them is
 * rejected before approval/handoff.
 */
export const PLATFORM_LIMITS: Readonly<Record<SocialPlatform, Readonly<Record<SocialContentType, PlatformLimit>>>> = {
  linkedin: {
    connection_note: { maxChars: 300, recommendedMaxChars: 280 },
    direct_message: { maxChars: 8000, recommendedMaxChars: 1200 },
    follow_up: { maxChars: 8000, recommendedMaxChars: 1000 },
  },
  instagram: {
    connection_note: { maxChars: 500, recommendedMaxChars: 300 },
    direct_message: { maxChars: 1000, recommendedMaxChars: 500 },
    follow_up: { maxChars: 1000, recommendedMaxChars: 400 },
  },
};

export type SocialDraftStatus = 'draft' | 'pending_approval' | 'approved' | 'rejected' | 'handed_off';

export const SOCIAL_DRAFT_STATUSES: readonly SocialDraftStatus[] = [
  'draft', 'pending_approval', 'approved', 'rejected', 'handed_off',
];

const MAX_REVISION_HISTORY = 20;

export interface RevisionHistoryEntry {
  content: string;
  charCount: number;
  savedAt: string;
}

export interface DraftValidation {
  valid: boolean;
  charCount: number;
  maxChars: number;
  recommendedMaxChars: number;
  issues: string[];
}

// ── Validation ──────────────────────────────────────────────────────

export function validateDraftContent(
  platform: string,
  contentType: string,
  content: string
): DraftValidation {
  const issues: string[] = [];
  const limit =
    PLATFORM_LIMITS[platform as SocialPlatform]?.[contentType as SocialContentType] ?? null;
  if (!limit) {
    return { valid: false, charCount: 0, maxChars: 0, recommendedMaxChars: 0, issues: [`Unsupported platform/content type: ${platform}/${contentType}`] };
  }
  const charCount = Array.from(content ?? '').length; // grapheme-aware enough for limits
  if (typeof content !== 'string' || content.trim().length === 0) {
    issues.push('Content is empty.');
  }
  if (charCount > limit.maxChars) {
    issues.push(`Content is ${charCount} characters — ${platform} ${contentType} allows at most ${limit.maxChars}.`);
  }
  return {
    valid: issues.length === 0,
    charCount,
    maxChars: limit.maxChars,
    recommendedMaxChars: limit.recommendedMaxChars,
    issues,
  };
}

function parseRevisionHistory(raw: string | null | undefined): RevisionHistoryEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RevisionHistoryEntry[]) : [];
  } catch {
    return [];
  }
}

// ── Types ────────────────────────────────────────────────────────────

export interface CreateSocialDraftInput {
  userId: string;
  orgId?: string | null;
  leadId?: string | null;
  campaignId?: string | null;
  platform: string;
  contentType: string;
  content: string;
}

export interface UpdateSocialDraftInput {
  draftId: string;
  userId: string;
  content: string;
}

export interface ReviewSocialDraftInput {
  draftId: string;
  reviewerId: string;
  approved: boolean;
  note?: string;
}

// ── Result shape ─────────────────────────────────────────────────────

export type SocialDraftResult<T = unknown> =
  | { ok: true; draft: T }
  | { ok: false; error: string; code: 'validation' | 'not_found' | 'forbidden_state' | 'invalid_input' };

// ── Core operations ──────────────────────────────────────────────────

export async function createSocialDraft(input: CreateSocialDraftInput): Promise<SocialDraftResult> {
  if (!SOCIAL_PLATFORMS.includes(input.platform as SocialPlatform)) {
    return { ok: false, error: `Unsupported platform: ${input.platform}`, code: 'invalid_input' };
  }
  if (!SOCIAL_CONTENT_TYPES.includes(input.contentType as SocialContentType)) {
    return { ok: false, error: `Unsupported content type: ${input.contentType}`, code: 'invalid_input' };
  }
  const validation = validateDraftContent(input.platform, input.contentType, input.content ?? '');
  if (!validation.valid) {
    return { ok: false, error: validation.issues.join(' '), code: 'validation' };
  }
  const draft = await db.socialDraft.create({
    data: {
      userId: input.userId,
      orgId: input.orgId ?? null,
      leadId: input.leadId ?? null,
      campaignId: input.campaignId ?? null,
      platform: input.platform,
      contentType: input.contentType,
      content: input.content,
      charCount: validation.charCount,
      status: 'draft',
      revision: 1,
      revisionHistory: JSON.stringify([]),
    },
  });
  return { ok: true, draft };
}

export async function getSocialDraft(draftId: string, userId: string) {
  // Tenant scoping: the unique id + userId must match — cross-tenant
  // fetches return not_found (no existence leak).
  const draft = await db.socialDraft.findFirst({ where: { id: draftId, userId } });
  return draft ?? null;
}

export async function listSocialDrafts(params: {
  userId: string;
  platform?: string;
  status?: string;
  leadId?: string;
  campaignId?: string;
  limit?: number;
  offset?: number;
}) {
  const where: Record<string, unknown> = { userId: params.userId };
  if (params.platform) where.platform = params.platform;
  if (params.status) where.status = params.status;
  if (params.leadId) where.leadId = params.leadId;
  if (params.campaignId) where.campaignId = params.campaignId;
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
  const offset = Math.max(params.offset ?? 0, 0);
  const [drafts, total] = await Promise.all([
    db.socialDraft.findMany({ where, orderBy: { updatedAt: 'desc' }, take: limit, skip: offset }),
    db.socialDraft.count({ where }),
  ]);
  return { drafts, total, limit, offset };
}

export async function updateSocialDraftContent(
  input: UpdateSocialDraftInput
): Promise<SocialDraftResult> {
  const draft = await db.socialDraft.findFirst({
    where: { id: input.draftId, userId: input.userId },
  });
  if (!draft) {
    return { ok: false, error: 'Draft not found.', code: 'not_found' };
  }
  if (draft.status !== 'draft' && draft.status !== 'rejected' && draft.status !== 'pending_approval') {
    return {
      ok: false,
      error: `A ${draft.status} draft cannot be edited.`,
      code: 'forbidden_state',
    };
  }
  const validation = validateDraftContent(draft.platform, draft.contentType, input.content ?? '');
  if (!validation.valid) {
    return { ok: false, error: validation.issues.join(' '), code: 'validation' };
  }
  // Revision history: append the PREVIOUS content (bounded).
  const history = parseRevisionHistory(draft.revisionHistory);
  history.push({ content: draft.content, charCount: draft.charCount, savedAt: new Date().toISOString() });
  const bounded = history.slice(-MAX_REVISION_HISTORY);
  const updated = await db.socialDraft.update({
    where: { id: draft.id },
    data: {
      content: input.content,
      charCount: validation.charCount,
      revision: draft.revision + 1,
      revisionHistory: JSON.stringify(bounded),
      // An edit resets the review state (fresh content needs fresh approval).
      status: draft.status === 'pending_approval' ? 'draft' : draft.status,
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: null,
    },
  });
  return { ok: true, draft: updated };
}

export async function submitSocialDraftForApproval(
  draftId: string,
  userId: string
): Promise<SocialDraftResult> {
  const draft = await db.socialDraft.findFirst({ where: { id: draftId, userId } });
  if (!draft) {
    return { ok: false, error: 'Draft not found.', code: 'not_found' };
  }
  if (draft.status !== 'draft' && draft.status !== 'rejected') {
    return { ok: false, error: `A ${draft.status} draft cannot be submitted for approval.`, code: 'forbidden_state' };
  }
  const updated = await db.socialDraft.update({
    where: { id: draft.id },
    data: { status: 'pending_approval' },
  });
  return { ok: true, draft: updated };
}

export async function reviewSocialDraft(input: ReviewSocialDraftInput): Promise<SocialDraftResult> {
  const draft = await db.socialDraft.findFirst({ where: { id: input.draftId, userId: input.reviewerId } });
  if (!draft) {
    return { ok: false, error: 'Draft not found.', code: 'not_found' };
  }
  if (draft.status !== 'pending_approval') {
    return { ok: false, error: `Only pending drafts can be reviewed (current: ${draft.status}).`, code: 'forbidden_state' };
  }
  const updated = await db.socialDraft.update({
    where: { id: draft.id },
    data: {
      status: input.approved ? 'approved' : 'rejected',
      reviewedBy: input.reviewerId,
      reviewedAt: new Date(),
      reviewNote: input.note ?? null,
    },
  });
  return { ok: true, draft: updated };
}

export async function markSocialDraftHandedOff(
  draftId: string,
  userId: string,
  note?: string
): Promise<SocialDraftResult> {
  const draft = await db.socialDraft.findFirst({ where: { id: draftId, userId } });
  if (!draft) {
    return { ok: false, error: 'Draft not found.', code: 'not_found' };
  }
  if (draft.status !== 'approved') {
    return {
      ok: false,
      error: 'Only HUMAN-APPROVED drafts can be marked handed off — this is the approval boundary.',
      code: 'forbidden_state',
    };
  }
  const updated = await db.socialDraft.update({
    where: { id: draft.id },
    data: { status: 'handed_off', handoffAt: new Date(), handoffNote: note ?? null },
  });
  return { ok: true, draft: updated };
}

export async function getSocialDraftQueueStats(userId: string) {
  const [byStatus, total] = await Promise.all([
    db.socialDraft.groupBy({ by: ['platform', 'status'], where: { userId }, _count: { _all: true } }),
    db.socialDraft.count({ where: { userId } }),
  ]);
  return { total, byStatus };
}
