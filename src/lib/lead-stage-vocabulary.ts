// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Canonical Lead Stage Vocabulary
//
// Single source of truth for the persisted `Lead.stage` values of the
// 12-stage acquisition lifecycle (NEW-01 / EXP-01, issue #207).
//
// Problem this module fixes (verified on branch `test` 2026-12-30):
// stage values were written by multiple services with FOUR different
// vocabularies, so the same lifecycle position was persisted under
// contradictory names — leads silently disappeared from pipeline
// buckets and cross-stage state became inconsistent:
//
//   • pipeline-service DEFAULT_STAGES:  discovered, analyzed, contacted,
//     replied, interested, negotiation, proposal_sent, closed_won, closed_lost
//   • UI LeadStage (src/lib/types.ts):  …, discussion, proposal, …, won, lost
//   • reply/meeting writers:            meeting_scheduled, meeting_completed
//   • autonomous-outreach-engine:        meeting_booked, won
//   • deals-create route:                proposal
//
// This module keeps the pipeline-service vocabulary as canonical (it is
// what the DB-seeded PipelineStage view reads) and adds the two meeting
// stages production writers already persist. It resolves the four
// UNAMBIGUOUS synonyms through `STAGE_ALIASES` only. It deliberately
// does NOT remap ambiguous legacy values (e.g. `replied_positive`,
// `discussion`, `awaiting_reply`) — those need an owner product
// decision and are documented as such on issue #219/#222.
// ═══════════════════════════════════════════════════════════════════

/**
 * Canonical, ordered lead stages. Order matches the seeded pipeline
 * stages (pipeline-service DEFAULT_STAGES) with the two meeting stages
 * production writers already use inserted between `interested` and
 * `negotiation` (completion persists `meeting_completed`; the lead then
 * advances to `negotiation` via the proposal/deal/user-driven moves —
 * see MEETING_STAGE_TRANSITIONS in meetings/crm-sync.ts, unified in
 * NEW-01).
 */
export const CANONICAL_LEAD_STAGES = [
  'discovered', // Stage 1  — Discover
  'analyzed', // Stages 2–5 — Research / Find Gaps / Opportunity Report / Score
  'contacted', // Stages 6–7 — Personalize / Outreach sent
  'replied', // Stage 8  — Reply received, not yet classified
  'interested', // Stage 8  — Reply classified as interest
  'meeting_scheduled', // Stage 9  — Meeting booked
  'meeting_completed', // Stage 9  — Meeting held / notes captured
  'negotiation', // Stage 10 — Pipeline negotiation
  'proposal_sent', // Stage 11 — Proposal delivered (Deal created)
  'closed_won', // Stage 12 — Close won
  'closed_lost', // Stage 12 — Close lost
] as const;

export type CanonicalLeadStage = (typeof CANONICAL_LEAD_STAGES)[number];

/**
 * Unambiguous legacy/UI synonyms → canonical stage. Only values that
 * mean exactly the same lifecycle position are listed; anything that
 * would require a semantic product decision is intentionally absent.
 */
export const STAGE_ALIASES: Readonly<Record<string, CanonicalLeadStage>> = {
  // Deals-create route previously wrote `proposal` (UI vocabulary) —
  // identical meaning to the seeded pipeline stage `proposal_sent`.
  proposal: 'proposal_sent',
  // autonomous-outreach-engine trigger target; every other writer uses
  // `meeting_scheduled`.
  meeting_booked: 'meeting_scheduled',
  // UI board / admin CRM vocabulary for the terminal close stages.
  won: 'closed_won',
  lost: 'closed_lost',
};

/** Stages from which creating a proposal (Deal) should advance the lead to `proposal_sent`. */
export const CANONICAL_PRE_PROPOSAL_STAGES: readonly CanonicalLeadStage[] = [
  'contacted',
  'replied',
  'interested',
  'meeting_scheduled',
  'meeting_completed',
];

/**
 * Whether `value` is already a canonical stage name.
 */
export function isCanonicalStage(value: string): value is CanonicalLeadStage {
  return (CANONICAL_LEAD_STAGES as readonly string[]).includes(value);
}

/**
 * Resolve a stage value to its canonical form.
 *
 * - canonical value → itself
 * - unambiguous legacy alias → its canonical stage
 * - anything else (unknown/ambiguous/legacy detail value) → `null`
 *
 * Writers should treat `null` as "not a valid stage to persist" and
 * reject the write; readers that must tolerate legacy rows can fall
 * back to the original value (see `resolveStageForDisplay`).
 */
export function toCanonicalStage(value: string): CanonicalLeadStage | null {
  if (isCanonicalStage(value)) return value;
  return STAGE_ALIASES[value] ?? null;
}

/**
 * Read-side tolerant resolver: canonical values and aliases resolve to
 * their canonical name; unknown values are returned unchanged so
 * legacy rows keep displaying instead of being blanked out.
 */
export function resolveStageForDisplay(value: string): string {
  return toCanonicalStage(value) ?? value;
}

// ═══════════════════════════════════════════════════════════════════
// NEW-01 §2.2 — documented legacy stage-value classification
//
// The authoritative compatibility & normalization policy for every
// `Lead.stage` value found in the codebase audit (2026-12-30). The
// full policy table with writer evidence and the open owner decisions
// lives in docs/product/REQUIREMENTS-TRACEABILITY.md (NEW-01 §2.2).
//
//   canonical          — the persisted vocabulary; accepted everywhere.
//   unambiguous_alias  — documented synonym; normalized on write,
//                        preserved read-side via resolveStageForDisplay.
//   ambiguous_legacy   — still written by legacy writers; NOT remapped
//                        (mapping would change business meaning — each
//                        requires an explicit product-owner decision).
//   invalid            — rejected at every write boundary (400/fail).
// ═══════════════════════════════════════════════════════════════════

export type StageValueClass =
  | 'canonical'
  | 'unambiguous_alias'
  | 'ambiguous_legacy'
  | 'invalid';

export interface StageValuePolicy {
  classification: StageValueClass;
  /** Canonical stage this value normalizes to (aliases/canonical only). */
  canonical: CanonicalLeadStage | null;
  /** Where the value still appears (writers → owners must decide). */
  note: string;
}

export const STAGE_VALUE_POLICY: Readonly<Record<string, StageValuePolicy>> = {
  // ── Canonical vocabulary ─────────────────────────────────────────
  discovered: { classification: 'canonical', canonical: 'discovered', note: 'seeded pipeline stage; lead-create default' },
  analyzed: { classification: 'canonical', canonical: 'analyzed', note: 'seeded pipeline stage; lifecycle stages 2-5 persist here' },
  contacted: { classification: 'canonical', canonical: 'contacted', note: 'seeded pipeline stage; outreach-sent writers' },
  replied: { classification: 'canonical', canonical: 'replied', note: 'seeded pipeline stage; reply received, not yet classified' },
  interested: { classification: 'canonical', canonical: 'interested', note: 'reply classified as interest (reply-intelligence writers)' },
  meeting_scheduled: { classification: 'canonical', canonical: 'meeting_scheduled', note: 'meeting orchestration/CRM writers' },
  meeting_completed: { classification: 'canonical', canonical: 'meeting_completed', note: 'meeting completion (root orchestration service)' },
  negotiation: { classification: 'canonical', canonical: 'negotiation', note: 'seeded pipeline stage' },
  proposal_sent: { classification: 'canonical', canonical: 'proposal_sent', note: 'deals-create route writes this on proposal' },
  closed_won: { classification: 'canonical', canonical: 'closed_won', note: 'deal accepted path' },
  closed_lost: { classification: 'canonical', canonical: 'closed_lost', note: 'deal rejected / not-interested paths' },

  // ── Unambiguous aliases (normalized on write since NEW-01 slice) ─
  proposal: { classification: 'unambiguous_alias', canonical: 'proposal_sent', note: 'UI board/admin-CRM vocabulary; deals-create previously wrote it raw' },
  meeting_booked: { classification: 'unambiguous_alias', canonical: 'meeting_scheduled', note: 'autonomous engine trigger vocabulary' },
  won: { classification: 'unambiguous_alias', canonical: 'closed_won', note: 'UI board/admin-CRM vocabulary' },
  lost: { classification: 'unambiguous_alias', canonical: 'closed_lost', note: 'UI board/admin-CRM vocabulary' },

  // ── Ambiguous legacy values — AWAITING OWNER DECISION ───────────
  // Classification: requires a documented product-owner decision
  // before production behavior changes. Writers listed for evidence.
  replied_positive: {
    classification: 'ambiguous_legacy',
    canonical: null,
    note: 'legacy reply-classification detail (lead-discovery/reply-handler positive branch pre-NEW-01); candidate mappings replied|interested need owner decision',
  },
  replied_negative: {
    classification: 'ambiguous_legacy',
    canonical: null,
    note: 'still written by lead-discovery/reply-handler (not_interested); candidate mappings replied|closed_lost need owner decision',
  },
  replied_neutral: {
    classification: 'ambiguous_legacy',
    canonical: null,
    note: 'still written by lead-discovery/reply-handler (needs_more_info); candidate mapping replied needs owner decision',
  },
  awaiting_reply: {
    classification: 'ambiguous_legacy',
    canonical: null,
    note: 'still written by lead-discovery/reply-handler (out_of_office); candidate mapping replied needs owner decision',
  },
  discussion: {
    classification: 'ambiguous_legacy',
    canonical: null,
    note: 'UI LeadStage/board column only; no canonical equivalent between interested and negotiation — needs owner decision',
  },
  proposal_pending: {
    classification: 'ambiguous_legacy',
    canonical: null,
    note: 'legacy meeting CRM vocabulary (meeting/crm-sync PipelineStage, dead meeting-service); no active writer after consolidation',
  },
  qualified: {
    classification: 'ambiguous_legacy',
    canonical: null,
    note: 'autonomous-sdr-pipeline STAGE_PROGRESSION; sits between interested and proposal in that engine model — needs owner decision',
  },
  enriched: {
    classification: 'ambiguous_legacy',
    canonical: null,
    note: 'autonomous-sdr-pipeline internal progression value; not part of the canonical lifecycle',
  },
  outreach_ready: {
    classification: 'ambiguous_legacy',
    canonical: null,
    note: 'autonomous-sdr-pipeline internal progression value; not part of the canonical lifecycle',
  },
  no_contact: {
    classification: 'ambiguous_legacy',
    canonical: null,
    note: 'outreach-sender failure-path value; candidate mapping contacted needs owner decision',
  },
  outreach_sent: {
    classification: 'ambiguous_legacy',
    canonical: null,
    note: 'outreach-sender success-path value; candidate mapping contacted needs owner decision',
  },
};

/** Classify any stage value; unknown values are `invalid` (rejected at write). */
export function classifyStageValue(value: string): StageValuePolicy {
  return (
    STAGE_VALUE_POLICY[value] ?? {
      classification: 'invalid',
      canonical: null,
      note: 'not part of the documented vocabulary — rejected at write boundaries',
    }
  );
}
