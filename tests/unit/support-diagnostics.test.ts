// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Redacted Support Diagnostics (NEW-09, #250)
// ═══════════════════════════════════════════════════════════════════
// Covers: bundle redaction (only allowed keys, no email/token-like
// values anywhere), observed counts, workspace scoping, ticket attach
// (fenced code block message + audit event), cross-tenant denial
// (404, per support conventions), and the escalation recorder wiring
// in the diagnostics route.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/db', () => ({
  db: {
    organization: { findUnique: vi.fn() },
    lead: { count: vi.fn() },
    task: { count: vi.fn() },
    deal: { count: vi.fn() },
    workflowExecution: { count: vi.fn() },
    supportTicket: { findUnique: vi.fn(), update: vi.fn() },
    supportTicketMessage: { create: vi.fn() },
    auditLog: { create: vi.fn() },
    adoptionEvent: { create: vi.fn() },
  },
}));

// support-service imports these; user-role attaches never call them,
// but the modules must load without side effects.
vi.mock('@/lib/notification-service', () => ({
  createNotification: vi.fn(),
}));
vi.mock('@/lib/email', () => ({
  sendEmail: vi.fn(),
}));

// The escalation recorder is wired best-effort in the diagnostics
// route; it is unit-tested in the onboarding suites — here it is
// mocked so the wiring itself can be asserted.
vi.mock('@/lib/onboarding/adoption-recorders', () => ({
  recordSupportEscalationCreated: vi.fn().mockResolvedValue({
    recorded: true,
    deduplicated: false,
  }),
}));

let currentUser: { id: string; orgId: string | null; role: string; plan: string };

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(
    async (
      _request: unknown,
      handler: (user: { id: string; orgId: string | null; role: string; plan: string }) => Promise<unknown>
    ) => handler(currentUser)
  ),
}));

// Preserve NextRequest; replace NextResponse.json with a plain object
// so assertions can read status/body directly (repo convention).
vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  return {
    ...actual,
    NextResponse: {
      ...actual.NextResponse,
      json: (body: unknown, init?: { status?: number }) => ({
        status: init?.status ?? 200,
        body,
        json: async () => body,
      }),
    },
  };
});

import { db } from '@/lib/db';
import { recordSupportEscalationCreated } from '@/lib/onboarding/adoption-recorders';
import {
  DIAGNOSTICS_REDACTION_POLICY,
  attachDiagnosticsToTicket,
  buildRedactedDiagnosticsBundle,
} from '@/lib/support/diagnostics-service';
import { GET as diagnosticsGET, POST as diagnosticsPOST } from '@/app/api/support/diagnostics/route';
import packageJson from '../../package.json';

const mockDb = db as unknown as {
  organization: { findUnique: ReturnType<typeof vi.fn> };
  lead: { count: ReturnType<typeof vi.fn> };
  task: { count: ReturnType<typeof vi.fn> };
  deal: { count: ReturnType<typeof vi.fn> };
  workflowExecution: { count: ReturnType<typeof vi.fn> };
  supportTicket: { findUnique: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  supportTicketMessage: { create: ReturnType<typeof vi.fn> };
  auditLog: { create: ReturnType<typeof vi.fn> };
};

const ORG_ACTOR = { id: 'user-1', orgId: 'org-1', role: 'member', plan: 'pro' };
const PERSONAL_ACTOR = { id: 'user-2', orgId: null, role: 'owner', plan: 'free' };

const OWN_TICKET = {
  id: 'ticket-1',
  userId: 'user-1',
  ticketNumber: 'SUP-2025-ABC123',
  status: 'OPEN',
};

beforeEach(() => {
  vi.clearAllMocks();
  currentUser = { ...ORG_ACTOR };
  mockDb.organization.findUnique.mockResolvedValue({ name: 'Acme Workspace' });
  mockDb.lead.count.mockResolvedValue(7);
  mockDb.task.count.mockResolvedValue(3);
  mockDb.deal.count.mockResolvedValue(2);
  mockDb.workflowExecution.count.mockResolvedValue(4);
  mockDb.supportTicket.findUnique.mockResolvedValue(OWN_TICKET);
  mockDb.supportTicketMessage.create.mockResolvedValue({ id: 'msg-1', content: '' });
  mockDb.supportTicket.update.mockResolvedValue(OWN_TICKET);
  mockDb.auditLog.create.mockResolvedValue({});
});

/** Recursively collect every string value in an object. */
function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out));
  else if (value && typeof value === 'object')
    Object.values(value).forEach((v) => collectStrings(v, out));
  return out;
}

// ── Bundle shape + redaction ───────────────────────────────────────

describe('buildRedactedDiagnosticsBundle — allowed keys only', () => {
  it('contains exactly the allowed top-level keys (snapshot)', async () => {
    const bundle = await buildRedactedDiagnosticsBundle({ actor: ORG_ACTOR });
    expect(Object.keys(bundle).sort()).toEqual([
      'appVersion',
      'counts',
      'featureAvailability',
      'generatedAt',
      'schema',
      'user',
      'workspace',
    ]);
    expect(Object.keys(bundle.workspace).sort()).toEqual(['orgId', 'orgName']);
    expect(Object.keys(bundle.user).sort()).toEqual(['plan', 'role', 'userId']);
    expect(Object.keys(bundle.counts).sort()).toEqual([
      'deals',
      'failedWorkflowRunsLast7d',
      'leads',
      'tasks',
    ]);
    expect(Object.keys(bundle.featureAvailability).sort()).toEqual([
      'mailboxWarmup',
      'socialPublishing',
      'whatsappAutomation',
    ]);
  });

  it('no string value anywhere looks like an email or a token', async () => {
    const bundle = await buildRedactedDiagnosticsBundle({ actor: ORG_ACTOR });
    const strings = collectStrings(bundle);
    expect(strings.length).toBeGreaterThan(0);
    for (const value of strings) {
      expect(value).not.toMatch(/@/); // no emails anywhere
      expect(value).not.toContain('aq_live_');
      expect(value).not.toContain('ghp_');
      expect(value).not.toContain('Bearer');
      expect(value).not.toMatch(/\bsk-[a-zA-Z0-9_-]{12,}\b/);
    }
  });

  it('feature availability honestly reports all three as unavailable', async () => {
    const bundle = await buildRedactedDiagnosticsBundle({ actor: ORG_ACTOR });
    expect(bundle.featureAvailability.mailboxWarmup.available).toBe(false);
    expect(bundle.featureAvailability.socialPublishing.available).toBe(false);
    expect(bundle.featureAvailability.whatsappAutomation.available).toBe(false);
    // The honest blocker texts are surfaced (product constants, not data).
    expect(bundle.featureAvailability.mailboxWarmup.note).toContain('No mailbox-warmup provider');
    expect(bundle.featureAvailability.socialPublishing.note).toContain('no LinkedIn/Instagram API access');
    expect(bundle.featureAvailability.whatsappAutomation.note).toContain('not yet available');
  });

  it('app version comes from package.json; ids/role/plan come from the actor', async () => {
    const bundle = await buildRedactedDiagnosticsBundle({ actor: ORG_ACTOR });
    expect(bundle.appVersion).toBe(packageJson.version);
    expect(bundle.user.userId).toBe('user-1');
    expect(bundle.user.role).toBe('member');
    expect(bundle.user.plan).toBe('pro');
    expect(bundle.workspace.orgId).toBe('org-1');
    expect(bundle.workspace.orgName).toBe('Acme Workspace');
    expect(bundle.schema).toBe('support.diagnostics/1');
  });
});

// ── Observed counts + scoping ──────────────────────────────────────

describe('buildRedactedDiagnosticsBundle — observed counts', () => {
  it('mocked counts surface verbatim in the bundle', async () => {
    const bundle = await buildRedactedDiagnosticsBundle({ actor: ORG_ACTOR });
    expect(bundle.counts.leads).toBe(7);
    expect(bundle.counts.tasks).toBe(3);
    expect(bundle.counts.deals).toBe(2);
    expect(bundle.counts.failedWorkflowRunsLast7d).toBe(4);
  });

  it('org actor: lead/task/deal counts are scoped on orgId', async () => {
    await buildRedactedDiagnosticsBundle({ actor: ORG_ACTOR });
    for (const model of ['lead', 'task', 'deal'] as const) {
      const where = mockDb[model].count.mock.calls[0][0].where;
      expect(where).toEqual({ orgId: 'org-1' });
    }
  });

  it('personal actor: counts are scoped on userId', async () => {
    await buildRedactedDiagnosticsBundle({ actor: PERSONAL_ACTOR });
    for (const model of ['lead', 'task', 'deal'] as const) {
      const where = mockDb[model].count.mock.calls[0][0].where;
      expect(where).toEqual({ userId: 'user-2' });
    }
    // No org lookup happens for personal workspaces.
    expect(mockDb.organization.findUnique).not.toHaveBeenCalled();
    const bundleFromPersonal = await buildRedactedDiagnosticsBundle({ actor: PERSONAL_ACTOR });
    expect(bundleFromPersonal.workspace.orgName).toBeNull();
  });

  it('failed workflow runs: failed status, ~7-day window, user-scoped', async () => {
    const before = Date.now();
    await buildRedactedDiagnosticsBundle({ actor: ORG_ACTOR });
    const after = Date.now();
    const where = mockDb.workflowExecution.count.mock.calls[0][0].where as {
      userId: string;
      status: string;
      createdAt: { gte: Date };
    };
    expect(where.userId).toBe('user-1');
    expect(where.status).toBe('failed');
    const gte = where.createdAt.gte.getTime();
    expect(gte).toBeGreaterThanOrEqual(before - 8 * 24 * 60 * 60 * 1000);
    expect(gte).toBeLessThanOrEqual(after - 6 * 24 * 60 * 60 * 1000);
  });

  it('a failed count query degrades to an honest zero, never throws', async () => {
    mockDb.lead.count.mockRejectedValue(new Error('db down'));
    const bundle = await buildRedactedDiagnosticsBundle({ actor: ORG_ACTOR });
    expect(bundle.counts.leads).toBe(0);
  });
});

// ── Attach to ticket ───────────────────────────────────────────────

describe('attachDiagnosticsToTicket', () => {
  it('writes a SupportTicketMessage with the bundle as a fenced code block', async () => {
    const result = await attachDiagnosticsToTicket({ actor: ORG_ACTOR, ticketId: 'ticket-1' });
    expect(result.messageId).toBe('msg-1');
    expect(result.ticketNumber).toBe('SUP-2025-ABC123');

    expect(mockDb.supportTicketMessage.create).toHaveBeenCalledTimes(1);
    const call = mockDb.supportTicketMessage.create.mock.calls[0][0];
    expect(call.data.ticketId).toBe('ticket-1');
    expect(call.data.authorId).toBe('user-1');
    expect(call.data.authorRole).toBe('user');
    expect(call.data.isInternal).toBe(false);
    // Fenced code block with the serialized bundle inside.
    expect(call.data.content).toContain('```json');
    expect(call.data.content).toContain('support.diagnostics/1');
    expect(call.data.content).toContain('"leads": 7');
    expect(call.data.content).toContain(DIAGNOSTICS_REDACTION_POLICY);
    // The attach refreshed the ticket activity (addTicketMessage).
    expect(mockDb.supportTicket.update).toHaveBeenCalled();
  });

  it('writes a best-effort audit event with the redaction policy', async () => {
    await attachDiagnosticsToTicket({ actor: ORG_ACTOR, ticketId: 'ticket-1' });
    expect(mockDb.auditLog.create).toHaveBeenCalledTimes(1);
    const call = mockDb.auditLog.create.mock.calls[0][0];
    expect(call.data.userId).toBe('user-1');
    expect(call.data.action).toBe('support_diagnostics_attached');
    expect(call.data.resource).toBe('support_ticket');
    expect(call.data.resourceId).toBe('ticket-1');
    expect(call.data.details).toContain('"redactionPolicy"');
    expect(call.data.details).toContain('Excluded by policy');
  });

  it('an audit failure never breaks the attach', async () => {
    mockDb.auditLog.create.mockRejectedValue(new Error('audit down'));
    const result = await attachDiagnosticsToTicket({ actor: ORG_ACTOR, ticketId: 'ticket-1' });
    expect(result.messageId).toBe('msg-1');
    expect(mockDb.supportTicketMessage.create).toHaveBeenCalledTimes(1);
  });

  it('cross-tenant ticket → SupportNotFoundError (ticket existence is not leaked)', async () => {
    mockDb.supportTicket.findUnique.mockResolvedValue({
      ...OWN_TICKET,
      userId: 'someone-else',
    });
    await expect(
      attachDiagnosticsToTicket({ actor: ORG_ACTOR, ticketId: 'ticket-1' })
    ).rejects.toThrow('Ticket not found.');
    expect(mockDb.supportTicketMessage.create).not.toHaveBeenCalled();
  });

  it('missing ticket → SupportNotFoundError', async () => {
    mockDb.supportTicket.findUnique.mockResolvedValue(null);
    await expect(
      attachDiagnosticsToTicket({ actor: ORG_ACTOR, ticketId: 'nope' })
    ).rejects.toThrow('Ticket not found.');
  });

  it('platform staff (super_admin) may attach to another user\u2019s ticket', async () => {
    mockDb.supportTicket.findUnique.mockResolvedValue({
      ...OWN_TICKET,
      userId: 'someone-else',
    });
    const staffActor = { ...ORG_ACTOR, role: 'super_admin' };
    const result = await attachDiagnosticsToTicket({ actor: staffActor, ticketId: 'ticket-1' });
    expect(result.messageId).toBe('msg-1');
  });
});

// ── Route ───────────────────────────────────────────────────────────

describe('GET /api/support/diagnostics', () => {
  it('returns the bundle plus the redaction policy for the caller\u2019s workspace', async () => {
    const res = (await diagnosticsGET(
      new NextRequest('http://x/api/support/diagnostics')
    )) as unknown as {
      status: number;
      body: { bundle: { counts: { leads: number } }; redactionPolicy: string };
    };
    expect(res.status).toBe(200);
    expect(res.body.bundle.counts.leads).toBe(7);
    expect(res.body.redactionPolicy).toBe(DIAGNOSTICS_REDACTION_POLICY);
  });
});

describe('POST /api/support/diagnostics', () => {
  function postRequest(body: unknown): NextRequest {
    return new NextRequest('http://x/api/support/diagnostics', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  it('attaches, returns the bundle, and wires the escalation recorder', async () => {
    const res = (await diagnosticsPOST(postRequest({ ticketId: 'ticket-1' }))) as unknown as {
      status: number;
      body: { attached: boolean; ticketNumber: string; redactionPolicy: string };
    };
    expect(res.status).toBe(200);
    expect(res.body.attached).toBe(true);
    expect(res.body.ticketNumber).toBe('SUP-2025-ABC123');
    expect(res.body.redactionPolicy).toBe(DIAGNOSTICS_REDACTION_POLICY);

    expect(recordSupportEscalationCreated).toHaveBeenCalledWith({
      userId: 'user-1',
      ticketNumber: 'SUP-2025-ABC123',
    });
    expect(mockDb.supportTicketMessage.create).toHaveBeenCalledTimes(1);
    expect(mockDb.auditLog.create).toHaveBeenCalledTimes(1);
  });

  it('a recorder failure never fails the attach (best-effort telemetry)', async () => {
    vi.mocked(recordSupportEscalationCreated).mockRejectedValueOnce(
      new Error('telemetry down')
    );
    const res = (await diagnosticsPOST(postRequest({ ticketId: 'ticket-1' }))) as unknown as {
      status: number;
    };
    expect(res.status).toBe(200);
  });

  it('cross-tenant ticket → 404 with the support-convention message', async () => {
    mockDb.supportTicket.findUnique.mockResolvedValue({
      ...OWN_TICKET,
      userId: 'someone-else',
    });
    const res = (await diagnosticsPOST(postRequest({ ticketId: 'ticket-1' }))) as unknown as {
      status: number;
      body: { error: string };
    };
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Ticket not found');
    expect(mockDb.supportTicketMessage.create).not.toHaveBeenCalled();
  });

  it('missing ticketId → 400', async () => {
    const res = (await diagnosticsPOST(postRequest({}))) as unknown as { status: number };
    expect(res.status).toBe(400);
  });

  it('invalid JSON body → 400', async () => {
    const res = (await diagnosticsPOST(
      new NextRequest('http://x/api/support/diagnostics', {
        method: 'POST',
        body: 'not json',
      })
    )) as unknown as { status: number };
    expect(res.status).toBe(400);
  });
});
