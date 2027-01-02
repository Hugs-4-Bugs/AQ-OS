// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Pipeline board column grouping (NEW-01 / EXP-01)
//
// Pure grouping rules for the pipeline board (src/components/dashboard/
// pipeline-tab.tsx). Extracted from the component so the display-safety
// invariants are unit-testable without rendering the DnD board.
//
// Owner requirement (NEW-01 §2.1): "No stage may disappear from the UI
// because its backend value is not included in the board's column
// mapping." The board therefore:
//   1. maps canonical values onto existing columns via the documented
//      UNAMBIGUOUS aliases only (same set as lead-stage-vocabulary);
//   2. derives an additional column for EVERY lead whose stage value is
//      not represented by a base column — meeting stages, `interested`,
//      and any legacy value still written by pre-canonical writers all
//      stay visible instead of silently vanishing from the board.
//
// Adding a DEDICATED persistent meeting column (and its position) is a
// separate owner product decision — see the NEW-01 decision record in
// docs/product/REQUIREMENTS-TRACEABILITY.md. This module guarantees
// visibility without making that decision.
// ═══════════════════════════════════════════════════════════════════

import { CANONICAL_LEAD_STAGES } from './lead-stage-vocabulary';

/**
 * Canonical persisted stages → existing board column, for the
 * UNAMBIGUOUS synonyms only (must stay in sync with STAGE_ALIASES in
 * src/lib/lead-stage-vocabulary.ts). `meeting_scheduled` /
 * `meeting_completed` / `interested` intentionally have no entry here:
 * folding them into another column would assert a semantic equivalence
 * that only the product owner can decide. They — and any other
 * unmapped value — get a derived column instead (see
 * derivedBoardColumns).
 */
export const CANONICAL_STAGE_TO_COLUMN: Record<string, string> = {
  proposal_sent: 'proposal',
  closed_won: 'won',
  closed_lost: 'lost',
};

/** The board column a lead's stage value renders under. */
export function boardColumnForStage(stage: string): string {
  return CANONICAL_STAGE_TO_COLUMN[stage] ?? stage;
}

/**
 * Group leads by board column. Every base column gets a key (so empty
 * columns still render), and every lead lands in exactly one group —
 * values without a base column are grouped under their own value so
 * they can be surfaced as derived columns instead of disappearing.
 */
export function groupLeadsByBoardColumn<T extends { stage: string }>(
  leads: T[],
  stageOrder: readonly string[]
): Record<string, T[]> {
  const grouped: Record<string, T[]> = {};
  for (const stage of stageOrder) {
    grouped[stage] = [];
  }
  for (const lead of leads) {
    const column = boardColumnForStage(lead.stage);
    if (!grouped[column]) grouped[column] = [];
    grouped[column].push(lead);
  }
  return grouped;
}

/**
 * Ordered list of extra column keys for stage values present in the
 * data but not covered by the base column order. Ordered by the
 * canonical lifecycle position where known (meeting stages appear
 * between the pre- and post-meeting columns), then by first appearance
 * in the data for values outside the canonical vocabulary. Derived
 * columns only exist while at least one lead is in that stage.
 */
export function derivedBoardColumns(
  grouped: Record<string, unknown[]>,
  stageOrder: readonly string[]
): string[] {
  const base = new Set(stageOrder);
  const extras: string[] = [];
  for (const key of Object.keys(grouped)) {
    if (!base.has(key) && (grouped[key]?.length ?? 0) > 0) {
      extras.push(key);
    }
  }
  const canonicalIndex = (v: string): number => {
    const i = (CANONICAL_LEAD_STAGES as readonly string[]).indexOf(v);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  // Stable: canonical values keep lifecycle order, unknown values keep
  // first-appearance order (Array.prototype.sort is stable in ES2019+).
  return extras.sort((a, b) => canonicalIndex(a) - canonicalIndex(b));
}
