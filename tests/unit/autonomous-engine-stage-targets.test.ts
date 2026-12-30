// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: autonomous engine stage targeting
// NEW-01 / EXP-01 (issues #207 / #221)
//
// The autonomous engine's trigger→stage map previously targeted the
// `meeting_booked` literal while every other writer persists
// `meeting_scheduled`, so a booked meeting produced a stage value no
// pipeline reader could bucket. These tests pin the canonical target
// and the forward-progression semantics for leads already at the
// canonical meeting stage.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi } from 'vitest';

// The engine module has heavy side-effect imports (SDK, db); stub the
// external boundaries so the pure function can be imported in isolation.
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('z-ai-web-dev-sdk', () => ({ default: { create: vi.fn() } }));

import { determineNextStage } from '@/lib/autonomous-outreach-engine';

describe('determineNextStage — canonical stage targeting (NEW-01 / EXP-01)', () => {
  it('targets meeting_scheduled (not the legacy meeting_booked) for the meeting_booked trigger', () => {
    const target = determineNextStage('interested', 'meeting_booked');
    expect(target).toBe('meeting_scheduled');
    expect(target).not.toBe('meeting_booked');
  });

  it('enforces forward-only progression for leads already at the canonical meeting stage', () => {
    // A lead already at meeting_scheduled must not be pushed backward by
    // an email_sent trigger.
    expect(determineNextStage('meeting_scheduled', 'email_sent')).toBeNull();
    // A later trigger still advances.
    expect(determineNextStage('meeting_scheduled', 'proposal_sent')).toBe('proposal_sent');
  });

  it('still allows the move for stages outside the engine order (legacy rows)', () => {
    expect(determineNextStage('replied_positive', 'email_sent')).toBe('contacted');
  });

  it('maps the remaining triggers to their canonical stages', () => {
    expect(determineNextStage('discovered', 'email_sent')).toBe('contacted');
    expect(determineNextStage('contacted', 'email_replied')).toBe('replied');
    expect(determineNextStage('replied', 'reply_classified')).toBe('interested');
  });
});
