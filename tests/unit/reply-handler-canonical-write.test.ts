// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Reply handler canonical stage write (NEW-01)
// issues #207, #222
//
// Regression coverage for the contradictory double-write defect in the
// positive-intent branch of processLeadReply: the branch previously
// persisted `stage: 'replied_positive'` (a legacy, non-canonical value)
// and immediately overwrote it via moveLeadToStage('replied'). If the
// canonical move failed, the lead was left stranded on a non-canonical
// value that no board column or reader resolves. The raw legacy write
// is gone; the canonical move is the only stage write in this branch.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  lead: {
    id: 'lead-reply-1',
    userId: 'user-reply-1',
    email: 'client@example.com',
    businessName: 'Reply Co',
    stage: 'contacted',
    replyScore: 40,
    isActive: true,
    techStack: null,
  },
  leadUpdates: [] as Array<Record<string, unknown>>,
  moves: [] as Array<{ leadId: string; stage: string; userId: string }>,
}));

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findFirst: vi.fn(async ({ where }: { where: { userId: string; email: string } }) =>
        where.userId === state.lead.userId && where.email === state.lead.email
          ? { ...state.lead }
          : null
      ),
      update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        state.leadUpdates.push(args.data);
        return { ...state.lead, ...args.data };
      }),
    },
    followUpReminder: { create: vi.fn(async () => ({})) },
    leadActivity: { create: vi.fn(async () => ({})) },
  },
}));

vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: vi.fn(async () => ({
    success: true,
    provider: 'mock',
    content: JSON.stringify({
      intent: 'interested',
      sentiment: 'positive',
      meetingRequested: false,
      suggestedReplyTone: 'enthusiastic',
      keyPoints: ['pricing'],
    }),
  })),
}));

vi.mock('@/lib/ai/ai-audit', () => ({ logAIAudit: vi.fn(async () => {}) }));
vi.mock('@/lib/lead-audit', () => ({ logAuditEvent: vi.fn(async () => {}) }));

vi.mock('@/lib/pipeline-service', () => ({
  moveLeadToStage: vi.fn(async (leadId: string, stage: string, userId: string) => {
    state.moves.push({ leadId, stage, userId });
    return { success: true, idempotent: false };
  }),
}));

vi.mock('@/lib/meetings/meeting-orchestration-service', () => ({
  orchestrateMeetingFromReply: vi.fn(async () => ({ success: false })),
}));

vi.mock('@/lib/notification-engine', () => ({
  sendNotification: vi.fn(async () => ({})),
  sendTelegramNotification: vi.fn(async () => ({})),
  sendWhatsAppNotification: vi.fn(async () => ({})),
}));

import { processLeadReply } from '@/lib/lead-discovery/reply-handler';
import { moveLeadToStage } from '@/lib/pipeline-service';

beforeEach(() => {
  state.leadUpdates.length = 0;
  state.moves.length = 0;
  vi.mocked(moveLeadToStage).mockClear();
});

describe('processLeadReply — canonical stage writes (NEW-01)', () => {
  it('positive reply updates score/status WITHOUT a raw legacy stage write', async () => {
    const result = await processLeadReply(
      {
        from: 'client@example.com',
        subject: 'Re: offer',
        body: 'This sounds interesting, what are your prices?',
        receivedAt: new Date().toISOString(),
        to: 'seller@example.com',
      },
      'user-reply-1'
    );

    expect(result.matched).toBe(true);

    // The score/status update must not carry a raw stage value.
    const firstUpdate = state.leadUpdates[0];
    expect(firstUpdate).toBeDefined();
    expect(firstUpdate.replyScore).toBe(60); // +20
    expect(firstUpdate.emailStatus).toBe('replied');
    expect('stage' in firstUpdate).toBe(false); // ← the defect: raw legacy stage write

    // The ONLY stage write goes through the validated canonical mover.
    expect(state.moves).toEqual([
      { leadId: 'lead-reply-1', stage: 'replied', userId: 'user-reply-1' },
    ]);
  });

  it('keeps no raw legacy stage write when the canonical move fails', async () => {
    vi.mocked(moveLeadToStage).mockRejectedValueOnce(new Error('move failed'));
    state.leadUpdates.length = 0;

    // The handler propagates the move failure to its caller (existing
    // behavior, unchanged). The regression contract under test: no raw
    // legacy stage value was persisted before the failure — before the
    // fix the lead was stranded on 'replied_positive'.
    await expect(
      processLeadReply(
        {
          from: 'client@example.com',
          subject: 'Re: offer',
          body: 'Interested',
          receivedAt: new Date().toISOString(),
          to: 'seller@example.com',
        },
        'user-reply-1'
      )
    ).rejects.toThrow('move failed');

    for (const update of state.leadUpdates) {
      expect('stage' in update).toBe(false);
    }
  });
});
