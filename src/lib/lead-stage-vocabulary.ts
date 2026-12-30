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
 * `negotiation` (matching MEETING_STAGE_TRANSITIONS: a held meeting
 * advances the lead to negotiation).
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
