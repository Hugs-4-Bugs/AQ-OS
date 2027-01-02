// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Canonical Lead Stage Vocabulary
// NEW-01 / EXP-01 (issue #207, children #219–#222)
//
// Regression coverage for the stage-vocabulary fragmentation defect:
// four vocabularies were being written to Lead.stage with contradictory
// values. These tests pin the canonical set, the unambiguous aliases and
// the fail-closed behaviour of `toCanonicalStage` for unknown values.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect } from 'vitest';

import {
  CANONICAL_LEAD_STAGES,
  CANONICAL_PRE_PROPOSAL_STAGES,
  STAGE_ALIASES,
  isCanonicalStage,
  toCanonicalStage,
  resolveStageForDisplay,
} from '@/lib/lead-stage-vocabulary';

describe('Canonical lead stage vocabulary (NEW-01 / EXP-01)', () => {
  it('contains exactly the seeded pipeline stages plus the two meeting stages production writers persist', () => {
    expect([...CANONICAL_LEAD_STAGES]).toEqual([
      'discovered',
      'analyzed',
      'contacted',
      'replied',
      'interested',
      'meeting_scheduled',
      'meeting_completed',
      'negotiation',
      'proposal_sent',
      'closed_won',
      'closed_lost',
    ]);
  });

  it('keeps every seeded DEFAULT_STAGES value canonical (pipeline view buckets stay valid)', () => {
    for (const stage of [
      'discovered',
      'analyzed',
      'contacted',
      'replied',
      'interested',
      'negotiation',
      'proposal_sent',
      'closed_won',
      'closed_lost',
    ]) {
      expect(isCanonicalStage(stage)).toBe(true);
      expect(toCanonicalStage(stage)).toBe(stage);
    }
  });

  it('maps every unambiguous legacy/UI synonym to its canonical stage', () => {
    expect(STAGE_ALIASES.proposal).toBe('proposal_sent');
    expect(STAGE_ALIASES.meeting_booked).toBe('meeting_scheduled');
    expect(STAGE_ALIASES.won).toBe('closed_won');
    expect(STAGE_ALIASES.lost).toBe('closed_lost');

    expect(toCanonicalStage('proposal')).toBe('proposal_sent');
    expect(toCanonicalStage('meeting_booked')).toBe('meeting_scheduled');
    expect(toCanonicalStage('won')).toBe('closed_won');
    expect(toCanonicalStage('lost')).toBe('closed_lost');
  });

  it('fails closed for unknown or ambiguous values — writers must reject, never guess', () => {
    // typos
    expect(toCanonicalStage('propsoal')).toBeNull();
    expect(toCanonicalStage('won ')).toBeNull();
    // ambiguous legacy values that need an owner product decision
    expect(toCanonicalStage('replied_positive')).toBeNull();
    expect(toCanonicalStage('replied_negative')).toBeNull();
    expect(toCanonicalStage('discussion')).toBeNull();
    expect(toCanonicalStage('awaiting_reply')).toBeNull();
    expect(toCanonicalStage('proposal_pending')).toBeNull();
    expect(toCanonicalStage('')).toBeNull();
    expect(toCanonicalStage('meeting')).toBeNull();
  });

  it('resolveStageForDisplay tolerates legacy rows on read: canonical/alias resolve, unknown passes through', () => {
    expect(resolveStageForDisplay('proposal')).toBe('proposal_sent');
    expect(resolveStageForDisplay('won')).toBe('closed_won');
    expect(resolveStageForDisplay('closed_won')).toBe('closed_won');
    // unknown legacy rows keep their original value — never blanked out
    expect(resolveStageForDisplay('replied_positive')).toBe('replied_positive');
    expect(resolveStageForDisplay('discussion')).toBe('discussion');
  });

  it('lists exactly the post-contact, pre-proposal stages for the deal-create gate', () => {
    expect([...CANONICAL_PRE_PROPOSAL_STAGES]).toEqual([
      'contacted',
      'replied',
      'interested',
      'meeting_scheduled',
      'meeting_completed',
    ]);
    // Terminal / discovery / negotiation stages are NOT pre-proposal
    expect(CANONICAL_PRE_PROPOSAL_STAGES).not.toContain('discovered');
    expect(CANONICAL_PRE_PROPOSAL_STAGES).not.toContain('negotiation');
    expect(CANONICAL_PRE_PROPOSAL_STAGES).not.toContain('proposal_sent');
    expect(CANONICAL_PRE_PROPOSAL_STAGES).not.toContain('closed_won');
  });
});
