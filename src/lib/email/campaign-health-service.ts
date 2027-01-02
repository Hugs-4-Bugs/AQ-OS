// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Campaign Sender Health (NEW-02 remainder, issue #208)
//
// Documented, honest rule-based health signal for an outreach
// campaign/sequence based on RECORDED events only:
//
//   RULE (product decision, surfaced verbatim in every result):
//     "hard_bounce_rate > 5% with >= 20 sends → needs_attention"
//     - fewer than 20 sends  → 'insufficient_data' (the ratio is not
//       meaningful; the published hardBounceRate is 0 below threshold)
//     - >= 20 sends and rate <= 5% → 'healthy'
//     - >= 20 sends and rate > 5%  → 'needs_attention'
//
// DATA SOURCES (chosen after inspecting the schema — every model is
// real and tenant-scoped by userId):
//   - OutreachMessage (userId, channel, status, sentAt, sequenceStep →
//     SequenceStep → OutreachSequence): the actual send pipeline for
//     outreach. Send statuses match email-analytics-service.ts.
//   - EmailBounce (userId, bounceType='hard', messageId → OutreachMessage.id):
//     the bounce ledger written by the bounce-intelligence pipeline.
//   - EmailSuppression (userId, reason): suppression-list context.
//   - AcquisitionCampaign (legacy): stores aggregate counters only
//     (sent/errors) with NO per-message linkage, so a hard-bounce rate
//     cannot be attributed to a legacy campaign row — the service
//     returns 'insufficient_data' with an honest reason instead of
//     inventing attribution.
//
// HONESTY CONTRACT:
//   - Bounces recorded WITHOUT a message link (EmailBounce.messageId
//     null) cannot be attributed to a specific sequence and are
//     documented as a limitation — they are not guessed in.
//   - 'healthy' is a rules-based label on the recorded bounce rate,
//     NOT a deliverability certification. SPF/DKIM/DMARC visibility
//     is a separate check (sender-domain-auth-service).
//   - Mailbox WARMUP is NOT implemented (no authorized provider
//     contract) — no warmup data exists and none is invented.
//   - This service does NOT change throttling or suppression behavior:
//     the existing pre-send gate (src/lib/email/pre-send-eligibility.ts)
//     owns eligibility; this is read-only observability.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ── Types ───────────────────────────────────────────────────────────

export type CampaignHealthStatus = 'healthy' | 'needs_attention' | 'insufficient_data' | 'not_found';

/** The documented product decision, surfaced verbatim in results. */
export const CAMPAIGN_HEALTH_RULE = 'hard_bounce_rate > 5% with >= 20 sends → needs_attention';

/** Rate threshold (5%) as a fraction. */
export const HARD_BOUNCE_RATE_THRESHOLD = 0.05;
/** Minimum sends before the rate is treated as meaningful. */
export const MIN_SENDS_FOR_RATE = 20;

/** Send statuses (same convention as email-analytics-service.ts). */
const EMAIL_SENT_STATUSES = ['sent', 'delivered', 'opened', 'replied', 'bounced'];

export interface CampaignHealthParams {
  /** Modern outreach sequence (OutreachSequence id) — full computation. */
  sequenceId?: string;
  /** Legacy AcquisitionCampaign id — counters only, no bounce attribution. */
  campaignId?: string;
  /** Owning user — every query is scoped by userId. */
  userId: string;
}

export interface CampaignHealthResult {
  sequenceId?: string;
  campaignId?: string;
  /** Observed count of email sends in the campaign. */
  sends: number;
  /**
   * Observed hard bounce count attributable to the campaign's
   * messages (EmailBounce.messageId → OutreachMessage.id). null when
   * attribution is not possible (legacy campaigns).
   */
  hardBounces: number | null;
  /** Rule-based rate: hardBounces/sends when sends >= 20, else 0. */
  hardBounceRate: number;
  /** The raw observed ratio regardless of the threshold (null when sends = 0). */
  rawHardBounceRatio: number | null;
  status: CampaignHealthStatus;
  /** The documented rule, verbatim. */
  rule: string;
  dataSources: string[];
  limitations: string[];
  suppression?: {
    hardBounceSuppressions: number;
    complaintSuppressions: number;
  };
  computedAt: string;
}

// ── Helpers ─────────────────────────────────────────────────────────

function classify(sends: number, hardBounces: number): {
  status: CampaignHealthStatus;
  hardBounceRate: number;
  rawHardBounceRatio: number | null;
} {
  const raw = sends > 0 ? hardBounces / sends : null;
  if (sends < MIN_SENDS_FOR_RATE) {
    // Below the minimum, the ratio is not meaningful — reported as 0
    // with status insufficient_data (and rawHardBounceRatio still shown).
    return { status: 'insufficient_data', hardBounceRate: 0, rawHardBounceRatio: raw };
  }
  const rate = (hardBounces / sends) as number;
  return {
    status: rate > HARD_BOUNCE_RATE_THRESHOLD ? 'needs_attention' : 'healthy',
    hardBounceRate: rate,
    rawHardBounceRatio: raw,
  };
}

const SHARED_LIMITATIONS = [
  'Rules-based label on recorded bounce events — not a deliverability certification. Email verification is not proof of inbox ownership.',
  'Mailbox warmup is NOT implemented in AcquisitionOS (no authorized provider contract); no warmup data exists and none is invented.',
  'Throttling and suppression eligibility are owned by the pre-send gate (src/lib/email/pre-send-eligibility.ts); this report does not change them.',
];

// ── Sequence health (full computation) ─────────────────────────────

async function getSequenceHealth(sequenceId: string, userId: string): Promise<CampaignHealthResult> {
  // Ownership check — tenant scoped.
  const sequence = await db.outreachSequence.findFirst({
    where: { id: sequenceId, userId },
    select: { id: true },
  });
  if (!sequence) {
    return {
      sequenceId,
      sends: 0,
      hardBounces: null,
      hardBounceRate: 0,
      rawHardBounceRatio: null,
      status: 'not_found',
      rule: CAMPAIGN_HEALTH_RULE,
      dataSources: [],
      limitations: ['No OutreachSequence with this id belongs to the caller.'],
      computedAt: new Date().toISOString(),
    };
  }

  // Sends: email-channel messages of this sequence that were actually
  // sent (relation filter sequenceStep.sequenceId).
  const sends = await db.outreachMessage.count({
    where: {
      userId,
      channel: 'email',
      status: { in: EMAIL_SENT_STATUSES },
      sequenceStep: { sequenceId },
    },
  });

  // Message ids of this sequence (for bounce attribution).
  const messages = await db.outreachMessage.findMany({
    where: { userId, channel: 'email', sequenceStep: { sequenceId } },
    select: { id: true },
  });
  const messageIds = messages.map((m) => m.id);

  // Hard bounces linked to this sequence's messages.
  let hardBounces = 0;
  if (messageIds.length > 0) {
    hardBounces = await db.emailBounce.count({
      where: { userId, bounceType: 'hard', messageId: { in: messageIds } },
    });
  }

  // Suppression-list context (user-scoped counts of recorded reasons).
  const [hardBounceSuppressions, complaintSuppressions] = await Promise.all([
    db.emailSuppression.count({ where: { userId, reason: 'hard_bounce' } }),
    db.emailSuppression.count({ where: { userId, reason: 'complaint' } }),
  ]);

  const { status, hardBounceRate, rawHardBounceRatio } = classify(sends, hardBounces);

  return {
    sequenceId,
    sends,
    hardBounces,
    hardBounceRate,
    rawHardBounceRatio,
    status,
    rule: CAMPAIGN_HEALTH_RULE,
    dataSources: [
      'OutreachMessage (channel, status, sequenceStep → OutreachSequence)',
      'EmailBounce (bounceType=hard, messageId → OutreachMessage.id)',
      'EmailSuppression (reason counts)',
    ],
    limitations: [
      ...SHARED_LIMITATIONS,
      'Hard bounces are attributed via EmailBounce.messageId → OutreachMessage.id; bounce rows recorded without a message link cannot be attributed and are excluded.',
    ],
    suppression: { hardBounceSuppressions, complaintSuppressions },
    computedAt: new Date().toISOString(),
  };
}

// ── Legacy campaign health (counters only, honest) ─────────────────

async function getLegacyCampaignHealth(campaignId: string, userId: string): Promise<CampaignHealthResult> {
  const campaign = await db.acquisitionCampaign.findFirst({
    where: { id: campaignId, userId },
    select: { sent: true },
  });
  if (!campaign) {
    return {
      campaignId,
      sends: 0,
      hardBounces: null,
      hardBounceRate: 0,
      rawHardBounceRatio: null,
      status: 'not_found',
      rule: CAMPAIGN_HEALTH_RULE,
      dataSources: [],
      limitations: ['No AcquisitionCampaign with this id belongs to the caller.'],
      computedAt: new Date().toISOString(),
    };
  }

  // AcquisitionCampaign stores aggregate counters only — there is no
  // per-message linkage, so a hard-bounce rate cannot be attributed.
  // Honest answer: insufficient_data, with the observed counter surfaced.
  return {
    campaignId,
    sends: campaign.sent,
    hardBounces: null,
    hardBounceRate: 0,
    rawHardBounceRatio: null,
    status: 'insufficient_data',
    rule: CAMPAIGN_HEALTH_RULE,
    dataSources: ['AcquisitionCampaign.sent (stored aggregate counter)'],
    limitations: [
      ...SHARED_LIMITATIONS,
      'Legacy AcquisitionCampaign rows store aggregate counters without per-message linkage — hard bounces cannot be attributed to the campaign, so no rate is computed. Use a sequenceId (OutreachSequence) for full bounce-attributed health.',
    ],
    computedAt: new Date().toISOString(),
  };
}

// ── Entry point ────────────────────────────────────────────────────

/**
 * Compute campaign sender health. Exactly one of sequenceId or
 * campaignId must be provided. Every query is scoped to userId.
 */
export async function getCampaignHealth(params: CampaignHealthParams): Promise<CampaignHealthResult> {
  const { sequenceId, campaignId, userId } = params;
  if (!userId) {
    throw new Error('userId is required for campaign health (tenant scoping).');
  }
  if (!sequenceId && !campaignId) {
    throw new Error('Provide sequenceId or campaignId.');
  }
  if (sequenceId && campaignId) {
    throw new Error('Provide either sequenceId or campaignId, not both.');
  }
  if (sequenceId) {
    return getSequenceHealth(sequenceId, userId);
  }
  return getLegacyCampaignHealth(campaignId as string, userId);
}
