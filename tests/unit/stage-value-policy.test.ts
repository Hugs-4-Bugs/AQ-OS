// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Stage value policy (NEW-01 §2.2) regression tests
//
// The documented compatibility & normalization policy for every
// Lead.stage value found in the 2026-12-30 audit. Full policy table:
// docs/product/REQUIREMENTS-TRACEABILITY.md (NEW-01 §2.2).
//
// Invariants under test:
//   1. canonical        → accepted at every write boundary, order-known.
//   2. unambiguous_alias→ normalized on write; resolves on read.
//   3. ambiguous_legacy → REJECTED at write (toCanonicalStage null),
//                         PRESERVED on read (display tolerance), and
//                         explicitly awaiting an owner decision.
//   4. anything else    → invalid.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect } from 'vitest';

import {
  CANONICAL_LEAD_STAGES,
  STAGE_ALIASES,
  STAGE_VALUE_POLICY,
  classifyStageValue,
  toCanonicalStage,
  resolveStageForDisplay,
  isCanonicalStage,
} from '@/lib/lead-stage-vocabulary';

// Every audited legacy value with a live or historical writer.
const AUDITED_AMBIGUOUS = [
  'replied_positive',
  'replied_negative',
  'replied_neutral',
  'awaiting_reply',
  'discussion',
  'proposal_pending',
  'qualified',
  'enriched',
  'outreach_ready',
  'no_contact',
  'outreach_sent',
] as const;

describe('NEW-01 §2.2 — stage value policy', () => {
  it('classifies every canonical stage as canonical and keeps it writable', () => {
    for (const stage of CANONICAL_LEAD_STAGES) {
      expect(classifyStageValue(stage).classification).toBe('canonical');
      expect(toCanonicalStage(stage)).toBe(stage);
      expect(isCanonicalStage(stage)).toBe(true);
    }
  });

  it('classifies exactly the four documented values as unambiguous aliases', () => {
    const aliases = Object.keys(STAGE_ALIASES);
    for (const value of aliases) {
      expect(classifyStageValue(value).classification).toBe('unambiguous_alias');
      expect(toCanonicalStage(value)).toBe(STAGE_ALIASES[value]);
    }
    const policyAliases = Object.entries(STAGE_VALUE_POLICY)
      .filter(([, p]) => p.classification === 'unambiguous_alias')
      .map(([v]) => v);
    expect(policyAliases.sort()).toEqual(aliases.sort());
  });

  it('each alias target is itself canonical (no chained mappings)', () => {
    for (const target of Object.values(STAGE_ALIASES)) {
      expect(isCanonicalStage(target)).toBe(true);
    }
  });

  it('ambiguous legacy values are rejected at write but preserved on read', () => {
    for (const value of AUDITED_AMBIGUOUS) {
      const policy = classifyStageValue(value);
      expect(policy.classification, `${value} must be classified`).toBe('ambiguous_legacy');
      expect(policy.canonical).toBeNull(); // no silent remap
      expect(toCanonicalStage(value), `${value} must be rejected at write`).toBeNull();
      expect(resolveStageForDisplay(value), `${value} must display unchanged`).toBe(value);
      expect(policy.note.length).toBeGreaterThan(10); // decision context documented
    }
  });

  it('covers every audited ambiguous value in the policy table', () => {
    // The policy table and the audit list must stay in sync: no audited
    // value may be silently dropped from the classification.
    for (const value of AUDITED_AMBIGUOUS) {
      expect(STAGE_VALUE_POLICY).toHaveProperty(value);
    }
    const tableAmbiguous = Object.entries(STAGE_VALUE_POLICY)
      .filter(([, p]) => p.classification === 'ambiguous_legacy')
      .map(([v]) => v);
    expect(tableAmbiguous.sort()).toEqual([...AUDITED_AMBIGUOUS].sort());
  });

  it('classifies unknown values as invalid', () => {
    for (const value of ['definitely_not_a_stage', 'won_won', '', 'DISCOVERED']) {
      expect(classifyStageValue(value).classification).toBe('invalid');
      expect(toCanonicalStage(value)).toBeNull();
    }
  });

  it('every policy entry is internally consistent with toCanonicalStage', () => {
    for (const [value, policy] of Object.entries(STAGE_VALUE_POLICY)) {
      expect(toCanonicalStage(value)).toBe(policy.canonical);
    }
  });
});
