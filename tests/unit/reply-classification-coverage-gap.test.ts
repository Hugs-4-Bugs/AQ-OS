// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Reply classification coverage-gap tests
// NEW-01 / EXP-01.4 (issues #221, #222)
//
// Issue #221 requires the Reply stage to classify replies, detect
// buying signals, and carry the lead forward. The 12-stage E2E covers
// ONE happy path (interested) and tests/unit/reply-handler-canonical-
// write.test.ts covers the older lead-discovery handler. These unit
// tests pin the full classification contract of the CURRENT reply
// pipeline (src/lib/reply-intelligence-service.ts):
//
//   • each intent advances the lead to the correct CANONICAL stage
//     (interested / meeting_scheduled / closed_lost), and out-of-office
//     leaves the stage untouched;
//   • buying signals are written back to the lead (notes JSON) and
//     persisted on the ConversationMessage;
//   • a reply_classified LeadActivity records every classification;
//   • the score fields update from the classification (replyScore from
//     confidence+signals, urgencyScore from the urgency bucket);
//   • meeting_request intent triggers the lead_reply workflow
//     evaluation exactly once;
//   • when the AI is unavailable, the rule-based fallback classifies
//     unsubscribe requests honestly (mark_lost / closed_lost).
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  leadUpdates: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
  activities: [] as Array<Record<string, unknown>>,
  conversationMessages: [] as Array<Record<string, unknown>>,
  leadNotes: [] as Array<Record<string, unknown>>,
  notifications: [] as Array<Record<string, unknown>>,
  workflows: [] as Array<unknown[]>,
  aiResponse: null as null | { success: boolean; provider: string; content?: string; error?: string },
}));

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      update: vi.fn(async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        state.leadUpdates.push(args);
        return {};
      }),
      findUnique: vi.fn(async () => ({ businessName: 'Cavalier Restaurant' })),
    },
    conversation: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async () => ({ id: 'conv-1' })),
    },
    conversationMessage: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.conversationMessages.push(data);
        return data;
      }),
    },
    leadNote: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.leadNotes.push(data);
        return data;
      }),
    },
    leadActivity: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.activities.push(data);
        return data;
      }),
    },
  },
}));

vi.mock('@/lib/credit-service', () => ({
  deductCredits: vi.fn(async () => ({ success: true, newBalance: 48 })),
}));

vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: vi.fn(async () => state.aiResponse),
}));

vi.mock('@/lib/ai/prompt-manager', () => ({
  sanitizePromptInput: vi.fn((v: string) => v),
}));

vi.mock('@/lib/notification-service', () => ({
  createNotification: vi.fn(async (args: Record<string, unknown>) => {
    state.notifications.push(args);
    return {};
  }),
}));

vi.mock('@/lib/workflow-triggers', () => ({
  evaluateTrigger: vi.fn(
    async (trigger: string, context: Record<string, unknown>, userId: string) => {
      state.workflows.push([trigger, context, userId]);
      return ['wexe-1'];
    }
  ),
}));

import { processIncomingReply } from '@/lib/reply-intelligence-service';

const LEAD_ID = 'lead-reply-1';
const USER_ID = 'user-reply-1';

function aiClassifies(payload: Record<string, unknown>) {
  state.aiResponse = { success: true, provider: 'z-ai', content: JSON.stringify(payload) };
}

beforeEach(() => {
  state.leadUpdates.length = 0;
  state.activities.length = 0;
  state.conversationMessages.length = 0;
  state.leadNotes.length = 0;
  state.notifications.length = 0;
  state.workflows.length = 0;
  state.aiResponse = null;
});

describe('processIncomingReply — classification → canonical stage + buying signals (#221)', () => {
  it('interested reply: stage `interested`, signals written back, activity recorded', async () => {
    aiClassifies({
      sentiment: 'positive',
      intent: 'interested',
      confidence: 0.8,
      buyingSignals: { asks_pricing: true, mentions_budget: false, wants_demo: false, mentions_timeline: false, refers_colleague: false, asks_features: false, compares_competitors: false, ready_to_buy: false, needs_approval: false },
      urgency: 'high',
      recommendedAction: 'reply_with_proposal',
      keyPhrases: ['pricing'],
      suggestedReply: 'Send the proposal',
    });

    const result = await processIncomingReply({
      userId: USER_ID,
      leadId: LEAD_ID,
      fromEmail: 'owner@cavalier.example',
      emailSubject: 'Re: booking question',
      emailContent: 'Interesting — what does it cost?',
    });

    expect(result.success).toBe(true);
    expect(result.leadUpdated).toBe(true);

    // Canonical stage + email status + score updates on the lead.
    const update = state.leadUpdates[0];
    expect(update.data.stage).toBe('interested');
    expect(update.data.emailStatus).toBe('replied');
    expect(update.data.replyScore).toBe(90); // min(100, 0.8*100 + 1 signal *10)
    expect(update.data.urgencyScore).toBe(80); // high → 80

    // Buying signals written back to the lead notes.
    const notes = JSON.parse(update.data.notes as string);
    expect(notes.replyIntel.buyingSignals).toEqual(['asks_pricing']);
    expect(notes.replyIntel.intent).toBe('interested');

    // reply_classified activity with the full classification metadata.
    const activity = state.activities[0];
    expect(activity.type).toBe('reply_classified');
    const meta = JSON.parse(activity.metadata as string);
    expect(meta.intent).toBe('interested');
    expect(meta.buyingSignals.asks_pricing).toBe(true);

    // The classification persists on the conversation message.
    const msg = state.conversationMessages[0];
    expect(msg.intent).toBe('interested');
    expect(JSON.parse(msg.buyingSignals as string).asks_pricing).toBe(true);

    // High urgency → a notification was dispatched to the owner.
    expect(state.notifications).toHaveLength(1);
  });

  it('meeting_request reply: stage `meeting_scheduled` + workflow evaluated exactly once', async () => {
    aiClassifies({
      sentiment: 'positive',
      intent: 'meeting_request',
      confidence: 0.9,
      buyingSignals: { wants_demo: true },
      urgency: 'high',
      recommendedAction: 'schedule_meeting',
    });

    const result = await processIncomingReply({
      userId: USER_ID,
      leadId: LEAD_ID,
      fromEmail: 'owner@cavalier.example',
      emailContent: 'Can we set up a call next week?',
    });

    expect(result.success).toBe(true);
    expect(result.workflowTriggered).toBe(true);
    expect(state.leadUpdates[0].data.stage).toBe('meeting_scheduled');
    expect(state.workflows).toHaveLength(1);
    expect(state.workflows[0]).toEqual([
      'lead_reply',
      { leadId: LEAD_ID, replyType: 'meeting_request', channelId: 'email' },
      USER_ID,
    ]);
  });

  it('not_interested reply: stage `closed_lost` (honest loss transition)', async () => {
    aiClassifies({
      sentiment: 'negative',
      intent: 'not_interested',
      confidence: 0.85,
      buyingSignals: {},
      urgency: 'low',
      recommendedAction: 'mark_lost',
    });

    await processIncomingReply({
      userId: USER_ID,
      leadId: LEAD_ID,
      fromEmail: 'owner@cavalier.example',
      emailContent: 'Not for us, thanks.',
    });

    expect(state.leadUpdates[0].data.stage).toBe('closed_lost');
  });

  it('out_of_office reply: stage is left untouched (no regression on a non-event)', async () => {
    aiClassifies({
      sentiment: 'neutral',
      intent: 'out_of_office',
      confidence: 0.95,
      buyingSignals: {},
      urgency: 'low',
      recommendedAction: 'follow_up_later',
    });

    await processIncomingReply({
      userId: USER_ID,
      leadId: LEAD_ID,
      fromEmail: 'owner@cavalier.example',
      emailContent: 'I am out of office until Monday.',
    });

    expect(state.leadUpdates).toHaveLength(1);
    expect('stage' in state.leadUpdates[0].data).toBe(false); // no stage write
  });

  it('rule-based fallback: unsubscribe text classifies honestly when the AI is unavailable', async () => {
    state.aiResponse = { success: false, provider: 'z-ai', error: 'provider down' };

    const result = await processIncomingReply({
      userId: USER_ID,
      leadId: LEAD_ID,
      fromEmail: 'owner@cavalier.example',
      emailContent: 'Please unsubscribe me from this mailing list.',
    });

    expect(result.success).toBe(true);
    expect(result.classification!.intent).toBe('unsubscribe_request');
    expect(result.classification!.recommendedAction).toBe('mark_lost');
    expect(state.leadUpdates[0].data.stage).toBe('closed_lost');
    expect(state.activities[0].type).toBe('reply_classified');
  });
});
