// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Meeting Intelligence (NEW-04, issue #210)
// Covers: facts validation (shapes, bounds, no-HTML), pure rules-based
// note classification (evidence-backed extraction, no invention,
// injection-safe, bounded), tenant-guarded upsert, extractFromNotes
// (happy path, no-notes, lead research snapshot scoping), follow-up
// task creation (bounds, linkage, tenant scope), pipeline-update
// confirm/reject (delegation to moveLeadToStage, honest failure
// surfacing), and the honest refusal of recording/transcription mode.
// ═══════════════════════════════════════════════════════════════════

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mockMeetingFindFirst = vi.hoisted(() => vi.fn());
const mockLeadFindFirst = vi.hoisted(() => vi.fn());
const mockTaskCreate = vi.hoisted(() => vi.fn());
const mockIntelligenceFindFirst = vi.hoisted(() => vi.fn());
const mockIntelligenceCreate = vi.hoisted(() => vi.fn());
const mockIntelligenceUpdate = vi.hoisted(() => vi.fn());
const mockMoveLeadToStage = vi.hoisted(() => vi.fn());

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (
    _request: unknown,
    handler: (user: { id: string; orgId: string | null }) => Promise<unknown>
  ) => handler({ id: 'user-1', orgId: null }),
}));

vi.mock('@/lib/db', () => ({
  db: {
    meeting: { findFirst: mockMeetingFindFirst },
    lead: { findFirst: mockLeadFindFirst },
    task: { create: mockTaskCreate },
    meetingIntelligence: {
      findFirst: mockIntelligenceFindFirst,
      create: mockIntelligenceCreate,
      update: mockIntelligenceUpdate,
    },
  },
}));

vi.mock('@/lib/pipeline-service', () => ({
  moveLeadToStage: mockMoveLeadToStage,
}));

import {
  validateMeetingFacts,
  validateNextActions,
  classifyNoteText,
  upsertMeetingIntelligence,
  extractFromNotes,
  createFollowUpTasks,
  confirmPipelineUpdate,
  rejectPipelineUpdate,
  assertSupportedExtractionMode,
  MEETING_INTELLIGENCE_LIMITS,
  RECORDING_TRANSCRIPTION_DISABLED_MESSAGE,
} from '@/lib/meetings/meeting-intelligence-service';
import { POST as extractPost } from '@/app/api/meetings/[id]/intelligence/extract/route';

// ── Fixtures ─────────────────────────────────────────────────────────

const baseMeeting = (overrides: Record<string, unknown> = {}) => ({
  id: 'meeting-1',
  userId: 'user-1',
  orgId: null,
  leadId: 'lead-1',
  dealId: null,
  title: 'Discovery call with Cafe Roma',
  status: 'completed',
  notes: null as string | null,
  startDateTime: new Date('2026-01-15T10:00:00.000Z'),
  endDateTime: new Date('2026-01-15T11:00:00.000Z'),
  ...overrides,
});

const baseIntelligence = (overrides: Record<string, unknown> = {}) => ({
  id: 'intel-1',
  meetingId: 'meeting-1',
  userId: 'user-1',
  orgId: null,
  researchContext: null as string | null,
  facts: '{}',
  nextActions: '[]',
  proposedStage: null as string | null,
  stageReasoning: null as string | null,
  confidence: 'medium',
  pipelineStatus: 'pending',
  confirmedBy: null as string | null,
  confirmedAt: null as Date | null,
  source: 'notes',
  createdAt: new Date('2026-01-15T12:00:00.000Z'),
  updatedAt: new Date('2026-01-15T12:00:00.000Z'),
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockMeetingFindFirst.mockResolvedValue(null);
  mockLeadFindFirst.mockResolvedValue(null);
  mockIntelligenceFindFirst.mockResolvedValue(null);
  mockIntelligenceCreate.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => baseIntelligence(data)
  );
  mockIntelligenceUpdate.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => baseIntelligence(data)
  );
  mockTaskCreate.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => ({ id: 'task-new', ...data })
  );
  mockMoveLeadToStage.mockResolvedValue({
    success: true,
    leadId: 'lead-1',
    fromStage: 'interested',
    toStage: 'negotiation',
  });
});

// ── validateMeetingFacts ─────────────────────────────────────────────

describe('validateMeetingFacts', () => {
  it('accepts plain string arrays across all five categories and normalizes evidence to empty', () => {
    const res = validateMeetingFacts({
      outcomes: ['Pilot agreed'],
      objections: ['Price concern'],
      buyingSignals: ['Asked for a proposal'],
      requirements: ['Needs API access'],
      painPoints: ['Manual invoicing pain'],
    });
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.facts.outcomes).toEqual([{ text: 'Pilot agreed', evidence: '' }]);
    expect(res.facts.painPoints).toEqual([{ text: 'Manual invoicing pain', evidence: '' }]);
  });

  it('accepts {text, evidence} objects and preserves the evidence quote', () => {
    const res = validateMeetingFacts({
      objections: [{ text: 'Worried about price', evidence: 'the price is too high' }],
    });
    expect(res.valid).toBe(true);
    expect(res.facts.objections).toEqual([
      { text: 'Worried about price', evidence: 'the price is too high' },
    ]);
  });

  it('rejects non-object input', () => {
    expect(validateMeetingFacts('nope').valid).toBe(false);
    expect(validateMeetingFacts(42).valid).toBe(false);
    expect(validateMeetingFacts(['array']).valid).toBe(false);
  });

  it('rejects a category exceeding the per-category bound', () => {
    const tooMany = Array.from(
      { length: MEETING_INTELLIGENCE_LIMITS.MAX_FACT_ITEMS_PER_CATEGORY + 1 },
      (_, i) => `fact ${i}`
    );
    const res = validateMeetingFacts({ outcomes: tooMany });
    expect(res.valid).toBe(false);
    expect(res.errors[0]).toContain('outcomes');
    expect(res.errors[0]).toContain(String(MEETING_INTELLIGENCE_LIMITS.MAX_FACT_ITEMS_PER_CATEGORY));
  });

  it('rejects HTML in fact text or evidence', () => {
    expect(validateMeetingFacts({ outcomes: ['<b>bold fact</b>'] }).valid).toBe(false);
    expect(
      validateMeetingFacts({ outcomes: [{ text: 'ok', evidence: '<script>x</script>' }] }).valid
    ).toBe(false);
  });

  it('rejects unknown categories and invalid item shapes', () => {
    const unknownCategory = validateMeetingFacts({ hallucinations: ['x'] });
    expect(unknownCategory.valid).toBe(false);
    expect(unknownCategory.errors[0]).toContain('hallucinations');

    const badItem = validateMeetingFacts({ outcomes: [42] });
    expect(badItem.valid).toBe(false);

    const missingText = validateMeetingFacts({ outcomes: [{ evidence: 'no text' }] });
    expect(missingText.valid).toBe(false);
  });

  it('de-duplicates exact repeats (case-insensitive)', () => {
    const res = validateMeetingFacts({ outcomes: ['Same fact', 'same fact'] });
    expect(res.valid).toBe(true);
    expect(res.facts.outcomes).toHaveLength(1);
  });

  it('treats null/undefined facts as valid-empty (partial updates allowed)', () => {
    expect(validateMeetingFacts(null).valid).toBe(true);
    expect(validateMeetingFacts(undefined).valid).toBe(true);
    expect(validateMeetingFacts({}).facts.outcomes).toEqual([]);
  });
});

// ── validateNextActions ──────────────────────────────────────────────

describe('validateNextActions', () => {
  it('normalizes {text, dueAt, assignee} entries with ISO dueAt', () => {
    const res = validateNextActions([
      { text: 'Send deck', dueAt: '2026-03-01', assignee: 'Alice' },
      'Plain string action',
    ]);
    expect(res.valid).toBe(true);
    expect(res.nextActions[0]).toEqual({
      text: 'Send deck',
      dueAt: '2026-03-01T00:00:00.000Z',
      assignee: 'Alice',
      evidence: '',
    });
    expect(res.nextActions[1].text).toBe('Plain string action');
  });

  it('rejects invalid dueAt dates, HTML and over-bound lists', () => {
    expect(validateNextActions([{ text: 'X', dueAt: 'not-a-date' }]).valid).toBe(false);
    expect(validateNextActions([{ text: '<b>X</b>' }]).valid).toBe(false);
    expect(
      validateNextActions(
        Array.from({ length: MEETING_INTELLIGENCE_LIMITS.MAX_NEXT_ACTIONS + 1 }, (_, i) => ({
          text: `a${i}`,
        }))
      ).valid
    ).toBe(false);
  });
});

// ── classifyNoteText (pure, rules-based) ─────────────────────────────

describe('classifyNoteText — evidence-backed extraction', () => {
  it('extracts objections, pain points and requirements with evidence quotes', () => {
    const note =
      'The team was concerned about the integration timeline. ' +
      'They are struggling with manual data entry every week. ' +
      'They need an API integration for billing.';
    const result = classifyNoteText(note);
    expect(result.facts.objections).toHaveLength(1);
    expect(result.facts.objections[0].evidence).toContain('concerned about the integration timeline');
    expect(result.facts.painPoints[0].evidence).toContain('struggling with manual data entry');
    expect(result.facts.requirements[0].evidence).toContain('API integration');
  });

  it('extracts buying signals and outcomes', () => {
    const note =
      'The owner asked for a proposal and wants to proceed next quarter. ' +
      'We agreed to run a two-week pilot.';
    const result = classifyNoteText(note);
    expect(result.facts.buyingSignals.length).toBeGreaterThanOrEqual(1);
    expect(result.facts.buyingSignals[0].evidence).toContain('asked for a proposal');
    expect(result.facts.outcomes[0].evidence).toContain('agreed to run a two-week pilot');
  });

  it('every extracted item quotes a segment of the original note (traceable)', () => {
    const note =
      'They were concerned about the price. We agreed to a pilot in March. ' +
      'The team needs an API integration.';
    const result = classifyNoteText(note);
    const allFacts = [
      ...result.facts.outcomes,
      ...result.facts.objections,
      ...result.facts.buyingSignals,
      ...result.facts.requirements,
      ...result.facts.painPoints,
    ];
    expect(allFacts.length).toBeGreaterThanOrEqual(3);
    for (const fact of allFacts) {
      expect(fact.evidence.length).toBeGreaterThan(0);
      expect(note).toContain(fact.evidence);
    }
    for (const action of result.nextActions) {
      expect(note).toContain(action.evidence);
    }
  });

  it('invents nothing from an unrelated note (all categories empty)', () => {
    const result = classifyNoteText('The weather was lovely today. Everyone enjoyed the coffee.');
    expect(result.facts.outcomes).toEqual([]);
    expect(result.facts.objections).toEqual([]);
    expect(result.facts.buyingSignals).toEqual([]);
    expect(result.facts.requirements).toEqual([]);
    expect(result.facts.painPoints).toEqual([]);
    expect(result.nextActions).toEqual([]);
  });

  it('extracts next actions with explicit ISO due dates and no invented assignees', () => {
    const result = classifyNoteText('I will send the proposal by 2026-03-01.');
    expect(result.nextActions).toHaveLength(1);
    expect(result.nextActions[0].text).toContain('send the proposal');
    expect(result.nextActions[0].dueAt).toBe('2026-03-01T00:00:00.000Z');
    expect(result.nextActions[0].assignee).toBeNull();
    expect(result.nextActions[0].evidence).toContain('send the proposal');
  });

  it('extracts checklist-style action lines without due dates', () => {
    const result = classifyNoteText('- Send the technical deck\n- follow up: call the CFO');
    expect(result.nextActions.length).toBeGreaterThanOrEqual(1);
    expect(result.nextActions[0].text.toLowerCase()).toContain('send the technical deck');
    expect(result.nextActions.every((a) => a.dueAt === null)).toBe(true);
  });

  it('empty or whitespace-only note yields empty intelligence and no stage proposal', () => {
    expect(classifyNoteText('').proposedStage).toBeNull();
    const blank = classifyNoteText('   \n  ');
    expect(blank.facts.outcomes).toEqual([]);
    expect(blank.proposedStage).toBeNull();
  });

  it('is injection-safe: HTML tags are stripped from extracted text and evidence', () => {
    const result = classifyNoteText(
      "<script>alert('x')</script> They were concerned about the pricing."
    );
    expect(result.facts.objections).toHaveLength(1);
    expect(result.facts.objections[0].text).not.toContain('<');
    expect(result.facts.objections[0].text).not.toContain('script');
    expect(result.facts.objections[0].evidence).not.toContain('<');
  });

  it('proposes the canonical stage conservatively from explicit language', () => {
    expect(classifyNoteText('They went with another provider in the end.').proposedStage).toBe(
      'closed_lost'
    );
    expect(classifyNoteText('They signed the agreement with us today.').proposedStage).toBe(
      'closed_won'
    );
    expect(
      classifyNoteText('We had a pricing discussion and talked budget.').proposedStage
    ).toBe('negotiation');
  });

  it('defaults to meeting_completed with low confidence when no explicit language exists', () => {
    const result = classifyNoteText('Nice intro call with the team about their process.');
    expect(result.proposedStage).toBe('meeting_completed');
    expect(result.confidence).toBe('low');
    expect(classifyNoteText('They signed the agreement with us today.').confidence).toBe('high');
  });

  it('bounds analysis to MAX_NOTE_LENGTH and flags truncation honestly', () => {
    const longNote = 'They were concerned about the price. '.repeat(1000); // 40k chars
    const result = classifyNoteText(longNote);
    expect(result.truncated).toBe(true);
    expect(result.analyzedChars).toBe(MEETING_INTELLIGENCE_LIMITS.MAX_NOTE_LENGTH);
    // Bounded fact extraction per category
    expect(result.facts.objections.length).toBeLessThanOrEqual(
      MEETING_INTELLIGENCE_LIMITS.MAX_FACT_ITEMS_PER_CATEGORY
    );
  });
});

// ── upsertMeetingIntelligence (tenant-guarded) ──────────────────────

describe('upsertMeetingIntelligence', () => {
  it('rejects a foreign meeting (tenant guard) before any intelligence write', async () => {
    mockMeetingFindFirst.mockResolvedValue(null);
    const res = await upsertMeetingIntelligence({
      meetingId: 'meeting-foreign',
      userId: 'user-1',
      facts: { outcomes: ['x'] },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
    expect(mockMeetingFindFirst).toHaveBeenCalledWith({
      where: { id: 'meeting-foreign', userId: 'user-1' },
    });
    expect(mockIntelligenceFindFirst).not.toHaveBeenCalled();
    expect(mockIntelligenceCreate).not.toHaveBeenCalled();
    expect(mockIntelligenceUpdate).not.toHaveBeenCalled();
  });

  it('creates a pending row with validated facts, next actions and source', async () => {
    mockMeetingFindFirst.mockResolvedValue(baseMeeting());
    const res = await upsertMeetingIntelligence({
      meetingId: 'meeting-1',
      userId: 'user-1',
      orgId: null,
      facts: { outcomes: ['Pilot agreed'] },
      nextActions: [{ text: 'Send pilot plan', dueAt: '2026-03-01T00:00:00.000Z', assignee: 'Me' }],
      proposedStage: 'meeting_completed',
      confidence: 'low',
      source: 'manual',
    });
    expect(res.ok).toBe(true);
    const createData = mockIntelligenceCreate.mock.calls[0][0].data;
    expect(createData.source).toBe('manual');
    expect(createData.pipelineStatus).toBe('pending');
    expect(createData.confidence).toBe('low');
    expect(JSON.parse(createData.facts).outcomes).toEqual([{ text: 'Pilot agreed', evidence: '' }]);
    expect(JSON.parse(createData.nextActions)[0].assignee).toBe('Me');
  });

  it('rejects a non-canonical proposedStage and lists the valid stages', async () => {
    mockMeetingFindFirst.mockResolvedValue(baseMeeting());
    const res = await upsertMeetingIntelligence({
      meetingId: 'meeting-1',
      userId: 'user-1',
      proposedStage: 'warp_speed',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('Valid stages');
      expect(res.error).toContain('meeting_completed');
    }
    expect(mockIntelligenceCreate).not.toHaveBeenCalled();
  });

  it('normalizes unambiguous stage aliases to their canonical form', async () => {
    mockMeetingFindFirst.mockResolvedValue(baseMeeting());
    const res = await upsertMeetingIntelligence({
      meetingId: 'meeting-1',
      userId: 'user-1',
      proposedStage: 'won',
    });
    expect(res.ok).toBe(true);
    expect(mockIntelligenceCreate.mock.calls[0][0].data.proposedStage).toBe('closed_won');
  });

  it('rejects invalid confidence values', async () => {
    mockMeetingFindFirst.mockResolvedValue(baseMeeting());
    const res = await upsertMeetingIntelligence({
      meetingId: 'meeting-1',
      userId: 'user-1',
      confidence: 'certain',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('low, medium, high');
  });

  it('refuses recording as a source (recording is not a valid source)', async () => {
    mockMeetingFindFirst.mockResolvedValue(baseMeeting());
    const res = await upsertMeetingIntelligence({
      meetingId: 'meeting-1',
      userId: 'user-1',
      source: 'recording',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('not a valid source');
  });

  it('preserves a confirmed pipeline status when the proposedStage is unchanged', async () => {
    mockMeetingFindFirst.mockResolvedValue(baseMeeting());
    mockIntelligenceFindFirst.mockResolvedValue(
      baseIntelligence({
        proposedStage: 'negotiation',
        pipelineStatus: 'confirmed',
        confirmedBy: 'user-1',
        confirmedAt: new Date('2026-01-20T10:00:00.000Z'),
      })
    );
    const res = await upsertMeetingIntelligence({
      meetingId: 'meeting-1',
      userId: 'user-1',
      proposedStage: 'negotiation',
      facts: {},
    });
    expect(res.ok).toBe(true);
    const updateData = mockIntelligenceUpdate.mock.calls[0][0].data;
    expect(updateData.pipelineStatus).toBe('confirmed');
    expect(updateData.confirmedBy).toBe('user-1');
  });

  it('resets to pending when the proposedStage changes (fresh proposal needs fresh confirmation)', async () => {
    mockMeetingFindFirst.mockResolvedValue(baseMeeting());
    mockIntelligenceFindFirst.mockResolvedValue(
      baseIntelligence({
        proposedStage: 'negotiation',
        pipelineStatus: 'confirmed',
        confirmedBy: 'user-1',
        confirmedAt: new Date('2026-01-20T10:00:00.000Z'),
      })
    );
    const res = await upsertMeetingIntelligence({
      meetingId: 'meeting-1',
      userId: 'user-1',
      proposedStage: 'proposal_sent',
      facts: {},
    });
    expect(res.ok).toBe(true);
    const updateData = mockIntelligenceUpdate.mock.calls[0][0].data;
    expect(updateData.pipelineStatus).toBe('pending');
    expect(updateData.confirmedBy).toBeNull();
    expect(updateData.confirmedAt).toBeNull();
  });
});

// ── extractFromNotes ─────────────────────────────────────────────────

describe('extractFromNotes', () => {
  it('extracts, persists with source=notes and attaches the tenant-scoped lead research snapshot', async () => {
    mockMeetingFindFirst.mockResolvedValue(
      baseMeeting({
        notes: 'They were concerned about the price. I will send the proposal by 2026-03-01.',
      })
    );
    mockLeadFindFirst.mockResolvedValue({
      businessName: 'Cafe Roma',
      opportunityNotes: 'Low online visibility',
      notes: null,
      scoreReasoning: 'High urgency, owner frustrated',
    });

    const res = await extractFromNotes({ meetingId: 'meeting-1', userId: 'user-1' });
    expect(res.ok).toBe(true);

    // Lead lookup is tenant-scoped.
    const leadWhere = mockLeadFindFirst.mock.calls[0][0].where;
    expect(leadWhere.id).toBe('lead-1');
    expect(leadWhere.userId).toBe('user-1');

    // Persisted with source=notes and evidence-backed facts.
    const createData = mockIntelligenceCreate.mock.calls[0][0].data;
    expect(createData.source).toBe('notes');
    const facts = JSON.parse(createData.facts);
    expect(facts.objections).toHaveLength(1);
    expect(facts.objections[0].evidence).toContain('concerned');

    // Research context snapshot attached to the row.
    const updateCall = mockIntelligenceUpdate.mock.calls[0][0];
    expect(updateCall.data.researchContext).toContain('Cafe Roma');
    const research = JSON.parse(updateCall.data.researchContext);
    expect(research.opportunityNotes).toBe('Low online visibility');
    expect(research.scoreReasoning).toBe('High urgency, owner frustrated');
  });

  it('works without a linked lead (no research context, notes still analyzed)', async () => {
    mockMeetingFindFirst.mockResolvedValue(
      baseMeeting({ leadId: null, notes: 'We agreed to a pilot in March.' })
    );
    const res = await extractFromNotes({ meetingId: 'meeting-1', userId: 'user-1' });
    expect(res.ok).toBe(true);
    expect(mockLeadFindFirst).not.toHaveBeenCalled();
    expect(mockIntelligenceUpdate).not.toHaveBeenCalled(); // no researchContext to attach
    if (res.ok) {
      expect(res.intelligence.facts.outcomes).toHaveLength(1);
      expect(res.classification.facts.outcomes[0].evidence).toContain('pilot');
    }
  });

  it('refuses honestly when the meeting has no notes', async () => {
    mockMeetingFindFirst.mockResolvedValue(baseMeeting({ notes: '   ' }));
    const res = await extractFromNotes({ meetingId: 'meeting-1', userId: 'user-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('no post-meeting notes');
    }
    expect(mockIntelligenceCreate).not.toHaveBeenCalled();
  });

  it('rejects a foreign meeting', async () => {
    mockMeetingFindFirst.mockResolvedValue(null);
    const res = await extractFromNotes({ meetingId: 'meeting-x', userId: 'user-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

// ── createFollowUpTasks ──────────────────────────────────────────────

describe('createFollowUpTasks', () => {
  it('creates tasks linked to the meeting, its lead and the acting user', async () => {
    mockMeetingFindFirst.mockResolvedValue(baseMeeting({ leadId: 'lead-9' }));
    const res = await createFollowUpTasks({
      meetingId: 'meeting-1',
      userId: 'user-1',
      actorId: 'user-1',
      tasks: [
        { title: 'Send proposal', dueAt: '2026-03-01T00:00:00.000Z', priority: 'high' },
        { title: 'Book technical review' },
      ],
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.tasks).toHaveLength(2);

    const first = mockTaskCreate.mock.calls[0][0].data;
    expect(first).toMatchObject({
      userId: 'user-1',
      meetingId: 'meeting-1',
      leadId: 'lead-9',
      priority: 'high',
      status: 'open',
    });
    const second = mockTaskCreate.mock.calls[1][0].data;
    expect(second.priority).toBe('medium');
    expect(second.dueAt).toBeNull();
  });

  it('bounds creation to 20 tasks per request', async () => {
    mockMeetingFindFirst.mockResolvedValue(baseMeeting());
    const tasks = Array.from({ length: 21 }, (_, i) => ({ title: `Task ${i}` }));
    const res = await createFollowUpTasks({
      meetingId: 'meeting-1',
      userId: 'user-1',
      actorId: 'user-1',
      tasks,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('20');
    expect(mockTaskCreate).not.toHaveBeenCalled();
  });

  it('rejects invalid priorities, HTML titles and empty task lists', async () => {
    mockMeetingFindFirst.mockResolvedValue(baseMeeting());
    const badPriority = await createFollowUpTasks({
      meetingId: 'meeting-1',
      userId: 'user-1',
      actorId: 'user-1',
      tasks: [{ title: 'X', priority: 'asap' }],
    });
    expect(badPriority.ok).toBe(false);

    const htmlTitle = await createFollowUpTasks({
      meetingId: 'meeting-1',
      userId: 'user-1',
      actorId: 'user-1',
      tasks: [{ title: '<img src=x onerror=alert(1)>' }],
    });
    expect(htmlTitle.ok).toBe(false);

    const empty = await createFollowUpTasks({
      meetingId: 'meeting-1',
      userId: 'user-1',
      actorId: 'user-1',
      tasks: [],
    });
    expect(empty.ok).toBe(false);
    expect(mockTaskCreate).not.toHaveBeenCalled();
  });

  it('rejects a foreign meeting (tenant scope)', async () => {
    mockMeetingFindFirst.mockResolvedValue(null);
    const res = await createFollowUpTasks({
      meetingId: 'meeting-foreign',
      userId: 'user-1',
      actorId: 'user-1',
      tasks: [{ title: 'X' }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
    expect(mockTaskCreate).not.toHaveBeenCalled();
  });
});

// ── confirmPipelineUpdate ────────────────────────────────────────────

describe('confirmPipelineUpdate', () => {
  it('delegates to moveLeadToStage and marks the row confirmed on success', async () => {
    mockIntelligenceFindFirst.mockResolvedValue(baseIntelligence({ proposedStage: 'negotiation' }));
    mockMeetingFindFirst.mockResolvedValue(baseMeeting({ leadId: 'lead-1' }));

    const res = await confirmPipelineUpdate({ meetingId: 'meeting-1', userId: 'user-1' });
    expect(res.ok).toBe(true);
    expect(mockMoveLeadToStage).toHaveBeenCalledTimes(1);
    expect(mockMoveLeadToStage).toHaveBeenCalledWith('lead-1', 'negotiation', 'user-1');

    const updateData = mockIntelligenceUpdate.mock.calls[0][0].data;
    expect(updateData.pipelineStatus).toBe('confirmed');
    expect(updateData.confirmedBy).toBe('user-1');
    expect(updateData.confirmedAt).toBeInstanceOf(Date);
  });

  it('surfaces moveLeadToStage failures honestly without marking confirmed', async () => {
    mockIntelligenceFindFirst.mockResolvedValue(baseIntelligence({ proposedStage: 'negotiation' }));
    mockMeetingFindFirst.mockResolvedValue(baseMeeting({ leadId: 'lead-1' }));
    mockMoveLeadToStage.mockResolvedValue({
      success: false,
      leadId: 'lead-1',
      fromStage: '',
      toStage: 'negotiation',
      error: 'Lead not found',
    });

    const res = await confirmPipelineUpdate({ meetingId: 'meeting-1', userId: 'user-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('pipeline_error');
      expect(res.error).toBe('Lead not found');
    }
    expect(mockIntelligenceUpdate).not.toHaveBeenCalled();
  });

  it('rejects confirmation when no stage was proposed', async () => {
    mockIntelligenceFindFirst.mockResolvedValue(baseIntelligence({ proposedStage: null }));
    const res = await confirmPipelineUpdate({ meetingId: 'meeting-1', userId: 'user-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden_state');
    expect(mockMoveLeadToStage).not.toHaveBeenCalled();
  });

  it('rejects confirmation when the update is already decided', async () => {
    mockIntelligenceFindFirst.mockResolvedValue(
      baseIntelligence({ proposedStage: 'negotiation', pipelineStatus: 'confirmed' })
    );
    const res = await confirmPipelineUpdate({ meetingId: 'meeting-1', userId: 'user-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden_state');
    expect(mockMoveLeadToStage).not.toHaveBeenCalled();
    expect(mockIntelligenceUpdate).not.toHaveBeenCalled();
  });

  it('rejects confirmation when the meeting has no linked lead', async () => {
    mockIntelligenceFindFirst.mockResolvedValue(baseIntelligence({ proposedStage: 'negotiation' }));
    mockMeetingFindFirst.mockResolvedValue(baseMeeting({ leadId: null }));
    const res = await confirmPipelineUpdate({ meetingId: 'meeting-1', userId: 'user-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('not linked to a lead');
    expect(mockMoveLeadToStage).not.toHaveBeenCalled();
  });

  it('scopes the intelligence lookup by userId (tenant isolation)', async () => {
    mockIntelligenceFindFirst.mockResolvedValue(null);
    const res = await confirmPipelineUpdate({ meetingId: 'meeting-1', userId: 'attacker' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
    expect(mockIntelligenceFindFirst).toHaveBeenCalledWith({
      where: { meetingId: 'meeting-1', userId: 'attacker' },
    });
  });

  it('never calls moveLeadToStage with a non-canonical persisted stage (validation upstream)', async () => {
    mockIntelligenceFindFirst.mockResolvedValue(baseIntelligence({ proposedStage: 'meeting_completed' }));
    mockMeetingFindFirst.mockResolvedValue(baseMeeting({ leadId: 'lead-1' }));
    mockMoveLeadToStage.mockResolvedValue({
      success: false,
      leadId: 'lead-1',
      fromStage: '',
      toStage: 'meeting_completed',
      error: 'Invalid pipeline stage',
    });
    const res = await confirmPipelineUpdate({ meetingId: 'meeting-1', userId: 'user-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe('Invalid pipeline stage');
  });
});

// ── rejectPipelineUpdate ─────────────────────────────────────────────

describe('rejectPipelineUpdate', () => {
  it('marks a pending proposal rejected without touching the lead', async () => {
    mockIntelligenceFindFirst.mockResolvedValue(baseIntelligence({ proposedStage: 'negotiation' }));
    const res = await rejectPipelineUpdate({ meetingId: 'meeting-1', userId: 'user-1' });
    expect(res.ok).toBe(true);
    expect(mockIntelligenceUpdate.mock.calls[0][0].data.pipelineStatus).toBe('rejected');
    expect(mockMoveLeadToStage).not.toHaveBeenCalled();
  });

  it('refuses to reject an already-decided update', async () => {
    mockIntelligenceFindFirst.mockResolvedValue(baseIntelligence({ pipelineStatus: 'rejected' }));
    const res = await rejectPipelineUpdate({ meetingId: 'meeting-1', userId: 'user-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden_state');
    expect(mockIntelligenceUpdate).not.toHaveBeenCalled();
  });

  it('returns not_found for foreign meetings (no existence leak)', async () => {
    mockIntelligenceFindFirst.mockResolvedValue(null);
    const res = await rejectPipelineUpdate({ meetingId: 'meeting-1', userId: 'attacker' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

// ── Recording / transcription refusal (honest boundary) ───────────────

describe('recording & transcription refusal', () => {
  it('refuses recording mode with the honest 501 message', () => {
    const refused = assertSupportedExtractionMode('recording');
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.status).toBe(501);
      expect(refused.error).toBe(RECORDING_TRANSCRIPTION_DISABLED_MESSAGE);
    }
  });

  it('refuses transcription-style modes and unknown modes differently', () => {
    for (const mode of ['transcription', 'transcript', 'audio']) {
      const refused = assertSupportedExtractionMode(mode);
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.status).toBe(501);
    }
    const unknown = assertSupportedExtractionMode('telepathy');
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.status).toBe(400);
  });

  it('accepts the notes mode and an absent mode', () => {
    expect(assertSupportedExtractionMode('notes').ok).toBe(true);
    expect(assertSupportedExtractionMode(undefined).ok).toBe(true);
    expect(assertSupportedExtractionMode(null).ok).toBe(true);
  });

  it('extract route answers 501 when recording mode is requested (route level)', async () => {
    const request = new NextRequest(
      'http://localhost/api/meetings/meeting-1/intelligence/extract',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'recording' }),
      }
    );
    const response = await extractPost(request, {
      params: Promise.resolve({ id: 'meeting-1' }),
    });
    expect(response.status).toBe(501);
    const body = (await response.json()) as { error: string; code: string };
    expect(body.error).toContain('not available');
    expect(body.code).toBe('RECORDING_TRANSCRIPTION_DISABLED');
    expect(mockIntelligenceCreate).not.toHaveBeenCalled();
  });
});
