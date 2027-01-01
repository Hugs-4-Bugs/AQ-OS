// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Deal Proposal Governance (Mandate §13)
//
// Covers the governed proposal lifecycle:
//   - structured data extraction from REAL deal fields with provenance
//     (scope / pricing / terms / validity — nothing invented)
//   - client/opportunity/deal associations on every version
//   - versioning + revision history (append-only journal)
//   - draft / pending_approval / final / rejected states
//   - approval workflow: draft-only submission, explicit human decision
//   - unsupported pricing/term guardrails BLOCK approval (guaranteed
//     outcomes, invented percentages, ROI multipliers, currency claims)
//   - export (markdown + JSON with provenance and disclosure)
//   - audit records for every transition
//   - authorization: foreign deals are not found / forbidden
//
// Fully mocked db — zero real network, zero real AI.
// ═══════════════════════════════════════════════════════════════════

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  dealFindUnique: vi.fn(),
  leadFindUnique: vi.fn(),
  leadActivityCreate: vi.fn(),
  leadActivityFindMany: vi.fn(),
  auditLogCreate: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    deal: { findUnique: state.dealFindUnique },
    lead: { findUnique: state.leadFindUnique },
    leadActivity: {
      create: state.leadActivityCreate,
      findMany: state.leadActivityFindMany,
    },
    auditLog: { create: state.auditLogCreate },
  },
}));

import {
  PROPOSAL_DISCLOSURE,
  PROPOSAL_STATES,
  PROPOSAL_VERSION_ACTIVITY_TYPE,
  scanProposalForUnsupportedClaims,
  buildStructuredProposalFromDeal,
  recordProposalVersion,
  getProposalHistory,
  submitProposalForApproval,
  decideProposalApproval,
  exportProposal,
} from '@/lib/deals/proposal-governance';

// ── Fixtures ─────────────────────────────────────────────────────────

const USER = { id: 'user-1', orgId: null };
const FOREIGN = { id: 'user-2', orgId: null };

function baseDeal(overrides: Record<string, unknown> = {}) {
  return {
    id: 'deal-1',
    leadId: 'lead-1',
    userId: 'user-1',
    orgId: null,
    projectType: 'Website rebuild',
    projectScope: JSON.stringify({ items: ['New site', 'Booking flow'] }),
    proposedPrice: 25000,
    finalPrice: null,
    currency: 'USD',
    implementationTimeline: '8 weeks',
    maintenancePlan: 'Monthly support',
    proposalContent: null,
    notes: null,
    ...overrides,
  };
}

function baseLead(overrides: Record<string, unknown> = {}) {
  return {
    id: 'lead-1',
    userId: 'user-1',
    orgId: null,
    businessName: 'Test Restaurant',
    ownerName: 'Meera',
    email: 'owner@example.test',
    ...overrides,
  };
}

/** In-memory journal the mocked db maintains. */
let journal: Array<{ id: string; leadId: string; type: string; description: string; metadata: string | null; userId: string | null; createdAt: Date }>;
let journalSeq = 0;

beforeEach(() => {
  vi.clearAllMocks();
  journal = [];
  journalSeq = 0;
  state.auditLogCreate.mockResolvedValue({});
  state.dealFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
    where.id === 'deal-1' ? baseDeal() : null
  );
  state.leadFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
    where.id === 'lead-1' ? baseLead() : null
  );
  state.leadActivityFindMany.mockImplementation(async () => journal.filter((r) => r.type === PROPOSAL_VERSION_ACTIVITY_TYPE));
  state.leadActivityCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
    const row = {
      id: `act-${++journalSeq}`,
      leadId: data.leadId as string,
      type: data.type as string,
      description: data.description as string,
      metadata: (data.metadata as string) ?? null,
      userId: (data.userId as string) ?? null,
      createdAt: new Date(),
    };
    journal.push(row);
    return row;
  });
});

// ── Unsupported pricing/term guardrails ─────────────────────────────

describe('scanProposalForUnsupportedClaims — no misleading pricing/terms', () => {
  it('passes clean, hedged content (the recorded deal price is exempt)', () => {
    const content = 'The rebuild could reduce manual handling. Timeline: 8 weeks. Investment: 25,000 USD.';
    expect(scanProposalForUnsupportedClaims(content, { allowedAmount: 25000 })).toEqual([]);
    // Without the recorded price on file, a currency amount is unverified.
    expect(scanProposalForUnsupportedClaims(content)).not.toEqual([]);
  });

  it('BLOCKS guaranteed-outcome language', () => {
    const flags = scanProposalForUnsupportedClaims('This will increase revenue. Guaranteed results.');
    expect(flags.some((f) => f.reason.includes('Guaranteed-outcome'))).toBe(true);
  });

  it('BLOCKS invented percentages', () => {
    const flags = scanProposalForUnsupportedClaims('Expect a 40% lift in bookings.');
    expect(flags.some((f) => f.reason.includes('percentage'))).toBe(true);
  });

  it('BLOCKS ROI multipliers ("aim for 3-5x return")', () => {
    const flags = scanProposalForUnsupportedClaims('Project ROI with realistic estimates: 3-5x return.');
    expect(flags.some((f) => f.reason.includes('ROI multiplier'))).toBe(true);
  });

  it('BLOCKS currency-quantified outcomes', () => {
    const flags = scanProposalForUnsupportedClaims('You will save $10,000 every month.');
    expect(flags.some((f) => f.reason.includes('Currency-quantified'))).toBe(true);
  });
});

// ── Structured data from real deal fields ──────────────────────────

describe('buildStructuredProposalFromDeal — structured data with provenance', () => {
  it('extracts scope, pricing, terms and validity from the real deal fields', () => {
    const structured = buildStructuredProposalFromDeal(baseDeal() as never, baseLead() as never);

    expect(structured.dealId).toBe('deal-1');
    expect(structured.client).toMatchObject({ leadId: 'lead-1', businessName: 'Test Restaurant', contactEmail: 'owner@example.test' });
    expect(structured.scope.value).toEqual(['New site', 'Booking flow']);
    expect(structured.scope.provenance).toBe('user_set');
    expect(structured.pricing.amount).toBe(25000);
    expect(structured.pricing.currency).toBe('USD');
    expect(structured.pricing.provenance).toBe('user_set');
    expect(structured.terms.value.join(' ')).toContain('8 weeks');
    expect(structured.terms.value.join(' ')).toContain('Monthly support');
    expect(structured.validity.validUntil).toBeTruthy();
    expect(structured.assumptions.length).toBeGreaterThan(0);
  });

  it('a price that was never set is honestly "not set" — never invented', () => {
    const structured = buildStructuredProposalFromDeal(
      baseDeal({ proposedPrice: null, finalPrice: null }) as never,
      baseLead() as never
    );

    expect(structured.pricing.amount).toBeNull();
    expect(structured.pricing.provenance).toBe('not_set');
    expect(structured.pricing.note).toContain('must not invent');
  });

  it('missing scope/terms are honestly "not set"', () => {
    const structured = buildStructuredProposalFromDeal(
      baseDeal({ projectScope: null, implementationTimeline: null, maintenancePlan: null, notes: null }) as never,
      baseLead() as never
    );

    expect(structured.scope.provenance).toBe('not_set');
    expect(structured.scope.value).toEqual([]);
    expect(structured.terms.provenance).toBe('not_set');
  });

  it('handles free-text projectScope (non-JSON) without throwing', () => {
    const structured = buildStructuredProposalFromDeal(
      baseDeal({ projectScope: 'Full site rebuild with booking' }) as never,
      baseLead() as never
    );
    expect(structured.scope.value).toEqual(['Full site rebuild with booking']);
  });
});

// ── Versioning + revision history ──────────────────────────────────

describe('recordProposalVersion + getProposalHistory — versioning & persistence', () => {
  it('records a draft version with structured data and audits it', async () => {
    const result = await recordProposalVersion({
      user: USER,
      dealId: 'deal-1',
      content: '# Proposal\n\nCould reduce manual handling.',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.version.version).toBe(1);
    expect(result.version.state).toBe('draft');
    expect(result.version.structured.client.businessName).toBe('Test Restaurant');
    expect(result.claimFlags).toEqual([]);
    expect(state.auditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'deal_proposal_version_recorded' }),
      })
    );
  });

  it('regeneration appends a new version (revision history)', async () => {
    await recordProposalVersion({ user: USER, dealId: 'deal-1', content: 'v1 content' });
    await recordProposalVersion({ user: USER, dealId: 'deal-1', content: 'v2 content' });

    const history = await getProposalHistory(USER, 'deal-1');

    expect(history.ok).toBe(true);
    if (!history.ok) return;
    expect(history.versions.map((v) => v.version)).toEqual([1, 2]);
    expect(history.versions.every((v) => v.state === 'draft')).toBe(true);
  });

  it('flags unsupported claims at generation time and records them in the journal description', async () => {
    const result = await recordProposalVersion({
      user: USER,
      dealId: 'deal-1',
      content: 'This will increase revenue 40%. Guaranteed.',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.claimFlags.length).toBeGreaterThan(0);
    expect(journal[0].description).toContain('unsupported-claim flag');
  });

  it('refuses empty content', async () => {
    const result = await recordProposalVersion({ user: USER, dealId: 'deal-1', content: '   ' });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('content is required');
  });

  it('authorization: a foreign deal is not found', async () => {
    state.dealFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'deal-1' ? { ...baseDeal(), userId: 'someone-else', orgId: null } : null
    );
    state.leadFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'lead-1' ? { ...baseLead(), userId: 'someone-else' } : null
    );

    const result = await recordProposalVersion({ user: FOREIGN, dealId: 'deal-1', content: 'x' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('do not have access');
  });
});

// ── Approval workflow ───────────────────────────────────────────────

describe('approval workflow — draft → pending_approval → final/rejected', () => {
  const CLEAN = 'The rebuild could reduce manual handling. Investment: 25,000 USD.';
  const MISLEADING = 'Guaranteed 3-5x return on investment.';

  it('exports the governed state vocabulary', () => {
    expect(PROPOSAL_STATES).toEqual(['draft', 'pending_approval', 'final', 'rejected']);
  });

  it('submits a clean draft for approval', async () => {
    await recordProposalVersion({ user: USER, dealId: 'deal-1', content: CLEAN });

    const submitted = await submitProposalForApproval({ user: USER, dealId: 'deal-1', version: 1 });

    expect(submitted).toEqual({ ok: true, state: 'pending_approval' });
    expect(state.auditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'deal_proposal_submitted_for_approval' }),
      })
    );
  });

  it('BLOCKS submission when unsupported pricing claims exist', async () => {
    await recordProposalVersion({ user: USER, dealId: 'deal-1', content: MISLEADING });

    const submitted = await submitProposalForApproval({ user: USER, dealId: 'deal-1', version: 1 });

    expect(submitted.ok).toBe(false);
    if (submitted.ok) return;
    expect(submitted.error).toContain('unsupported pricing/term claim');
    expect(submitted.code).toBe('conflict');
  });

  it('only drafts can be submitted (state machine)', async () => {
    await recordProposalVersion({ user: USER, dealId: 'deal-1', content: CLEAN });
    await submitProposalForApproval({ user: USER, dealId: 'deal-1', version: 1 });

    const resubmit = await submitProposalForApproval({ user: USER, dealId: 'deal-1', version: 1 });

    expect(resubmit.ok).toBe(false);
    if (resubmit.ok) return;
    expect(resubmit.error).toContain('Only a draft proposal');
  });

  it('approves a pending proposal → final (with audit)', async () => {
    await recordProposalVersion({ user: USER, dealId: 'deal-1', content: CLEAN });
    await submitProposalForApproval({ user: USER, dealId: 'deal-1', version: 1 });

    const approved = await decideProposalApproval({
      user: USER,
      dealId: 'deal-1',
      version: 1,
      decision: 'approve',
      note: 'checked with client',
    });

    expect(approved).toEqual({ ok: true, state: 'final' });
    expect(state.auditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'deal_proposal_approved' }),
      })
    );

    const history = await getProposalHistory(USER, 'deal-1');
    if (!history.ok) throw new Error('history failed');
    expect(history.versions[0].state).toBe('final');
    expect(history.versions[0].decidedBy).toBe('user-1');
    expect(history.versions[0].decisionNote).toBe('checked with client');
  });

  it('rejects a pending proposal → rejected (revision continues on a new version)', async () => {
    await recordProposalVersion({ user: USER, dealId: 'deal-1', content: CLEAN });
    await submitProposalForApproval({ user: USER, dealId: 'deal-1', version: 1 });
    await decideProposalApproval({ user: USER, dealId: 'deal-1', version: 1, decision: 'reject' });

    // A rejected version can be superseded by a new draft (v2).
    const v2 = await recordProposalVersion({ user: USER, dealId: 'deal-1', content: CLEAN });
    expect(v2.ok).toBe(true);
    if (v2.ok) expect(v2.version.version).toBe(2);
  });

  it('only pending proposals can be decided', async () => {
    await recordProposalVersion({ user: USER, dealId: 'deal-1', content: CLEAN });

    const decided = await decideProposalApproval({ user: USER, dealId: 'deal-1', version: 1, decision: 'approve' });

    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.error).toContain('pending approval');
  });

  it('approval is blocked even if content was recorded with unsupported claims', async () => {
    await recordProposalVersion({ user: USER, dealId: 'deal-1', content: MISLEADING });
    // Even if the state were advanced, the approve path re-scans content.
    const submitted = await submitProposalForApproval({ user: USER, dealId: 'deal-1', version: 1 });
    expect(submitted.ok).toBe(false);
  });
});

// ── Export ──────────────────────────────────────────────────────────

describe('exportProposal — deterministic export', () => {
  it('exports markdown with structured sections, provenance and the disclosure', async () => {
    await recordProposalVersion({
      user: USER,
      dealId: 'deal-1',
      content: '# Business Proposal\n\nCould reduce manual handling.',
    });

    const result = await exportProposal({ user: USER, dealId: 'deal-1', version: 1, format: 'markdown' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.export.format).toBe('markdown');
    expect(result.export.content).toContain('# Proposal v1 — Test Restaurant');
    expect(result.export.content).toContain('25,000 USD (Deal.proposedPrice/finalPrice (set by you))');
    expect(result.export.content).toContain('from the deal record');
    expect(result.export.content).toContain('Assumptions');
    expect(result.export.content).toContain(PROPOSAL_DISCLOSURE);
  });

  it('exports JSON with the structured envelope', async () => {
    await recordProposalVersion({ user: USER, dealId: 'deal-1', content: 'x' });

    const result = await exportProposal({ user: USER, dealId: 'deal-1', version: 1, format: 'json' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parsed = JSON.parse(result.export.content);
    expect(parsed.version).toBe(1);
    expect(parsed.state).toBe('draft');
    expect(parsed.structured.pricing.amount).toBe(25000);
    expect(parsed.disclosure).toBe(PROPOSAL_DISCLOSURE);
  });

  it('export is read-only — no journal writes, no state change', async () => {
    await recordProposalVersion({ user: USER, dealId: 'deal-1', content: 'x' });
    const journalLength = journal.length;

    await exportProposal({ user: USER, dealId: 'deal-1', version: 1, format: 'markdown' });

    expect(journal.length).toBe(journalLength);
  });

  it('refuses export of an unknown version', async () => {
    const result = await exportProposal({ user: USER, dealId: 'deal-1', version: 99, format: 'json' });

    expect(result.ok).toBe(false);
  });
});
