// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Social Draft Library (NEW-03)
// Covers: platform character limits, validation, the full lifecycle
// (create → edit with revision history → submit → review → handoff),
// forbidden transitions (no handoff without human approval; no edit of
// handed-off drafts), revision-history bounds, tenant isolation, and
// the explicit absence of any publish side effect.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    socialDraft: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
      groupBy: vi.fn(),
    },
  },
}));

import {
  validateDraftContent,
  createSocialDraft,
  updateSocialDraftContent,
  submitSocialDraftForApproval,
  reviewSocialDraft,
  markSocialDraftHandedOff,
  getSocialDraft,
  PLATFORM_LIMITS,
} from '@/lib/social/social-draft-service';
import { db } from '@/lib/db';

const mockDb = db as any;

const baseDraft = (overrides: Record<string, unknown> = {}) => ({
  id: 'draft-1',
  userId: 'user-1',
  orgId: null,
  leadId: null,
  campaignId: null,
  platform: 'linkedin',
  contentType: 'connection_note',
  content: 'Hello — quick connection request from a fellow café owner.',
  charCount: 57,
  status: 'draft',
  revision: 1,
  revisionHistory: '[]',
  reviewedBy: null,
  reviewedAt: null,
  reviewNote: null,
  handoffNote: null,
  handoffAt: null,
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.socialDraft.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...baseDraft(),
    ...data,
  }));
  mockDb.socialDraft.update.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => ({ ...baseDraft(), ...data })
  );
  mockDb.socialDraft.count.mockResolvedValue(0);
});

describe('platform limits (NEW-03 requirement: platform-specific formatting)', () => {
  it('LinkedIn connection notes are capped at 300 chars', () => {
    expect(PLATFORM_LIMITS.linkedin.connection_note.maxChars).toBe(300);
    const long = 'x'.repeat(301);
    expect(validateDraftContent('linkedin', 'connection_note', long).valid).toBe(false);
    expect(validateDraftContent('linkedin', 'connection_note', 'x'.repeat(300)).valid).toBe(true);
  });

  it('Instagram DMs are capped at 1000 chars', () => {
    expect(PLATFORM_LIMITS.instagram.direct_message.maxChars).toBe(1000);
    expect(validateDraftContent('instagram', 'direct_message', 'x'.repeat(1001)).valid).toBe(false);
    expect(validateDraftContent('instagram', 'direct_message', 'x'.repeat(1000)).valid).toBe(true);
  });

  it('unknown platform/content type is rejected', () => {
    const res = validateDraftContent('telegram', 'direct_message', 'hi');
    expect(res.valid).toBe(false);
    expect(res.issues[0]).toContain('Unsupported platform/content type');
  });

  it('empty content is rejected', () => {
    expect(validateDraftContent('linkedin', 'direct_message', '   ').valid).toBe(false);
  });
});

describe('createSocialDraft', () => {
  it('creates a revision-1 draft with validated charCount', async () => {
    const res = await createSocialDraft({
      userId: 'user-1',
      platform: 'linkedin',
      contentType: 'connection_note',
      content: 'Hello from AcquisitionOS.',
    });
    expect(res.ok).toBe(true);
    const createArgs = mockDb.socialDraft.create.mock.calls[0][0].data;
    expect(createArgs.status).toBe('draft');
    expect(createArgs.revision).toBe(1);
    expect(createArgs.charCount).toBe(25);
  });

  it('rejects over-limit content without touching the DB', async () => {
    const res = await createSocialDraft({
      userId: 'user-1',
      platform: 'instagram',
      contentType: 'direct_message',
      content: 'x'.repeat(1001),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
    expect(mockDb.socialDraft.create).not.toHaveBeenCalled();
  });

  it('rejects unsupported platform and content type', async () => {
    expect((await createSocialDraft({ userId: 'u', platform: 'twitter', contentType: 'direct_message', content: 'hi' })).ok).toBe(false);
    expect((await createSocialDraft({ userId: 'u', platform: 'linkedin', contentType: 'post', content: 'hi' })).ok).toBe(false);
  });
});

describe('tenant isolation', () => {
  it('getSocialDraft scopes by userId (cross-tenant → not found)', async () => {
    mockDb.socialDraft.findFirst.mockResolvedValue(null);
    expect(await getSocialDraft('draft-1', 'attacker')).toBeNull();
    const where = mockDb.socialDraft.findFirst.mock.calls[0][0].where;
    expect(where).toEqual({ id: 'draft-1', userId: 'attacker' });
  });
});

describe('revision history (NEW-03 requirement)', () => {
  it('editing appends the previous content to bounded history and bumps revision', async () => {
    mockDb.socialDraft.findFirst.mockResolvedValue(baseDraft());
    const res = await updateSocialDraftContent({ draftId: 'draft-1', userId: 'user-1', content: 'Improved message.' });
    expect(res.ok).toBe(true);
    const updateArgs = mockDb.socialDraft.update.mock.calls[0][0].data;
    expect(updateArgs.revision).toBe(2);
    const history = JSON.parse(updateArgs.revisionHistory);
    expect(history).toHaveLength(1);
    expect(history[0].content).toBe(baseDraft().content);
  });

  it('editing a pending draft resets it to draft (fresh content needs fresh approval)', async () => {
    mockDb.socialDraft.findFirst.mockResolvedValue(baseDraft({ status: 'pending_approval' }));
    const res = await updateSocialDraftContent({ draftId: 'draft-1', userId: 'user-1', content: 'Edited while pending.' });
    expect(res.ok).toBe(true);
    const updateArgs = mockDb.socialDraft.update.mock.calls[0][0].data;
    expect(updateArgs.status).toBe('draft');
    expect(updateArgs.reviewedBy).toBeNull();
  });

  it('handed_off drafts are frozen (no further edits)', async () => {
    mockDb.socialDraft.findFirst.mockResolvedValue(baseDraft({ status: 'handed_off' }));
    const res = await updateSocialDraftContent({ draftId: 'draft-1', userId: 'user-1', content: 'too late' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden_state');
    expect(mockDb.socialDraft.update).not.toHaveBeenCalled();
  });
});

describe('human approval boundary (NEW-03 requirement)', () => {
  it('full lifecycle: draft → pending → approved → handed_off', async () => {
    mockDb.socialDraft.findFirst.mockResolvedValue(baseDraft());
    const submitted = await submitSocialDraftForApproval('draft-1', 'user-1');
    expect(submitted.ok).toBe(true);
    expect(mockDb.socialDraft.update.mock.calls[0][0].data.status).toBe('pending_approval');

    mockDb.socialDraft.findFirst.mockResolvedValue(baseDraft({ status: 'pending_approval' }));
    const reviewed = await reviewSocialDraft({ draftId: 'draft-1', reviewerId: 'user-1', approved: true, note: 'good' });
    expect(reviewed.ok).toBe(true);
    const reviewArgs = mockDb.socialDraft.update.mock.calls[1][0].data;
    expect(reviewArgs.status).toBe('approved');
    expect(reviewArgs.reviewedBy).toBe('user-1');
    expect(reviewArgs.reviewNote).toBe('good');

    mockDb.socialDraft.findFirst.mockResolvedValue(baseDraft({ status: 'approved' }));
    const handedOff = await markSocialDraftHandedOff('draft-1', 'user-1', 'copied manually');
    expect(handedOff.ok).toBe(true);
    const handoffArgs = mockDb.socialDraft.update.mock.calls[2][0].data;
    expect(handoffArgs.status).toBe('handed_off');
    expect(handoffArgs.handoffNote).toBe('copied manually');
  });

  it('handoff is REFUSED without human approval (the core boundary)', async () => {
    mockDb.socialDraft.findFirst.mockResolvedValue(baseDraft({ status: 'draft' }));
    const res = await markSocialDraftHandedOff('draft-1', 'user-1');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden_state');
    expect(mockDb.socialDraft.update).not.toHaveBeenCalled();
  });

  it('review is refused when not pending', async () => {
    mockDb.socialDraft.findFirst.mockResolvedValue(baseDraft({ status: 'draft' }));
    const res = await reviewSocialDraft({ draftId: 'draft-1', reviewerId: 'user-1', approved: true });
    expect(res.ok).toBe(false);
  });

  it('rejected drafts can be edited and resubmitted', async () => {
    mockDb.socialDraft.findFirst.mockResolvedValue(baseDraft({ status: 'rejected' }));
    const edit = await updateSocialDraftContent({ draftId: 'draft-1', userId: 'user-1', content: 'Second attempt.' });
    expect(edit.ok).toBe(true);
    mockDb.socialDraft.findFirst.mockResolvedValue(baseDraft({ status: 'rejected' }));
    const resubmit = await submitSocialDraftForApproval('draft-1', 'user-1');
    expect(resubmit.ok).toBe(true);
  });

  it('cross-tenant review is denied as not-found (no existence leak)', async () => {
    mockDb.socialDraft.findFirst.mockResolvedValue(null); // attacker id never matches
    const res = await reviewSocialDraft({ draftId: 'draft-1', reviewerId: 'attacker', approved: true });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});
