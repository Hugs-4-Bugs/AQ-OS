// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Pipeline board grouping regression tests
// NEW-01 / EXP-01 (issues #207, #222) — owner requirement §2.1:
// "No stage may disappear from the UI because its backend value is
// not included in the board's column mapping."
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect } from 'vitest';

import {
  boardColumnForStage,
  groupLeadsByBoardColumn,
  derivedBoardColumns,
  CANONICAL_STAGE_TO_COLUMN,
} from '@/lib/pipeline-board-grouping';
import { STAGE_ORDER } from '@/lib/types';
import { STAGE_ALIASES, CANONICAL_LEAD_STAGES } from '@/lib/lead-stage-vocabulary';

const lead = (id: string, stage: string) => ({ id, stage });

describe('pipeline board grouping — NEW-01 §2.1 display safety', () => {
  it('keeps the mapping limited to the documented unambiguous aliases', () => {
    // The column mapping must stay in sync with the vocabulary aliases:
    // every alias maps onto an existing base column, and nothing else
    // silently folds onto another column.
    expect(Object.keys(CANONICAL_STAGE_TO_COLUMN).sort()).toEqual(
      ['closed_lost', 'closed_won', 'proposal_sent']
    );
    // The three mapped values are exactly the alias targets that have a
    // same-named base column (proposal/won/lost).
    for (const [canonical, column] of Object.entries(CANONICAL_STAGE_TO_COLUMN)) {
      expect(STAGE_ORDER).toContain(column);
      expect(Object.values(STAGE_ALIASES)).toContain(canonical as never);
    }
  });

  it('groups every base column, including empty ones', () => {
    const grouped = groupLeadsByBoardColumn([], STAGE_ORDER);
    expect(Object.keys(grouped).sort()).toEqual([...STAGE_ORDER].sort());
    for (const stage of STAGE_ORDER) {
      expect(grouped[stage]).toEqual([]);
    }
  });

  it('folds unambiguous canonical values onto existing base columns', () => {
    const grouped = groupLeadsByBoardColumn(
      [lead('a', 'proposal_sent'), lead('b', 'closed_won'), lead('c', 'closed_lost')],
      STAGE_ORDER
    );
    expect(grouped.proposal.map((l) => l.id)).toEqual(['a']);
    expect(grouped.won.map((l) => l.id)).toEqual(['b']);
    expect(grouped.lost.map((l) => l.id)).toEqual(['c']);
  });

  it('keeps meeting-stage leads visible via derived columns (regression)', () => {
    // Before NEW-01 §2.1: leads at meeting_scheduled / meeting_completed /
    // interested were grouped under keys the board never rendered — they
    // silently disappeared from the UI.
    const grouped = groupLeadsByBoardColumn(
      [lead('m1', 'meeting_scheduled'), lead('m2', 'meeting_completed'), lead('i1', 'interested')],
      STAGE_ORDER
    );
    const derived = derivedBoardColumns(grouped, STAGE_ORDER);
    expect(derived).toContain('meeting_scheduled');
    expect(derived).toContain('meeting_completed');
    expect(derived).toContain('interested');
    expect(grouped.meeting_scheduled.map((l) => l.id)).toEqual(['m1']);
    expect(grouped.meeting_completed.map((l) => l.id)).toEqual(['m2']);
    expect(grouped.interested.map((l) => l.id)).toEqual(['i1']);
  });

  it('orders derived canonical columns by lifecycle position', () => {
    const grouped = groupLeadsByBoardColumn(
      [lead('a', 'meeting_completed'), lead('b', 'meeting_scheduled'), lead('c', 'interested')],
      STAGE_ORDER
    );
    const derived = derivedBoardColumns(grouped, STAGE_ORDER);
    // Canonical order: … interested < meeting_scheduled < meeting_completed …
    expect(derived).toEqual(['interested', 'meeting_scheduled', 'meeting_completed']);
  });

  it('keeps legacy and unknown stage values visible instead of dropping them', () => {
    const grouped = groupLeadsByBoardColumn(
      [lead('l1', 'replied_positive'), lead('l2', 'qualified')],
      STAGE_ORDER
    );
    const derived = derivedBoardColumns(grouped, STAGE_ORDER);
    expect(derived).toContain('replied_positive');
    expect(derived).toContain('qualified');
    expect(grouped.replied_positive.map((l) => l.id)).toEqual(['l1']);
    expect(grouped.qualified.map((l) => l.id)).toEqual(['l2']);
  });

  it('does not create derived columns for base columns with no leads', () => {
    const grouped = groupLeadsByBoardColumn([lead('a', 'discovered')], STAGE_ORDER);
    expect(derivedBoardColumns(grouped, STAGE_ORDER)).toEqual([]);
  });

  it('every canonical vocabulary stage resolves to a visible column', () => {
    // The complete NEW-01 invariant: for EVERY canonical stage value, a
    // lead in that stage lands in either a base column or a derived
    // column — never in a group the board would not render.
    for (const stage of CANONICAL_LEAD_STAGES) {
      const grouped = groupLeadsByBoardColumn([lead('x', stage)], STAGE_ORDER);
      const column = boardColumnForStage(stage);
      // boardColumnForStage returns string (derived columns may be non-UI values by design),
      // so the membership check uses a readonly string[] view of the base columns.
      const baseColumns: readonly string[] = STAGE_ORDER;
      const visible =
        baseColumns.includes(column) || derivedBoardColumns(grouped, STAGE_ORDER).includes(column);
      expect(visible, `stage ${stage} must map to a visible board column`).toBe(true);
      expect(grouped[column].map((l) => l.id)).toEqual(['x']);
    }
  });

  it('derives columns only while at least one lead is in the stage', () => {
    const grouped = groupLeadsByBoardColumn([lead('a', 'discovered')], STAGE_ORDER);
    // An empty derived key must not appear (only keys with leads count).
    const withEmptyExtra = { ...grouped, meeting_scheduled: [] };
    expect(derivedBoardColumns(withEmptyExtra, STAGE_ORDER)).toEqual([]);
  });
});
