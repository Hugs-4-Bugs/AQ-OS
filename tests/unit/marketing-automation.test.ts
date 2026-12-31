// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Marketing Automation (NEW-11 S4, #256)
// Covers: campaign DDL role matrix, name uniqueness, per-type step
// config validation, position gap rejection, status transition
// validation, enrollment (bounded segment evaluation, idempotency,
// contactRef derivation), the suppression exit path (no step
// executes), the audit-log-backed frequency cap, the no-send parking
// of outbound steps, approval gates (session-actor approver only),
// wait-step time handling, completed journeys and paused campaigns.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    campaign: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), count: vi.fn() },
    campaignStep: { findMany: vi.fn(), create: vi.fn(), deleteMany: vi.fn(), count: vi.fn() },
    campaignMembership: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
    },
    suppressionEntry: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), delete: vi.fn(), count: vi.fn() },
    auditLog: { create: vi.fn(), count: vi.fn() },
    customObjectSegment: { findUnique: vi.fn() },
    customObject: { findFirst: vi.fn() },
    customObjectField: { findMany: vi.fn() },
    customObjectRecord: { findMany: vi.fn(), count: vi.fn() },
    task: { create: vi.fn() },
    socialDraft: { create: vi.fn() },
    webhookEndpoint: { findMany: vi.fn() },
    webhookDelivery: { findFirst: vi.fn(), create: vi.fn() },
  },
}));

// Keep the REAL webhook constants (event vocabulary drives step
// validation); only the enqueue itself is a spy.
vi.mock('@/lib/webhooks/outbound-webhook-service', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('@/lib/webhooks/outbound-webhook-service')
  >();
  return { ...actual, publishEvent: vi.fn() };
});

import {
  createCampaign,
  updateCampaign,
  enrollMembers,
  approveStep,
  advanceCampaign,
} from '@/lib/marketing-automation/campaign-service';
import {
  addSuppressionEntry,
  removeSuppressionEntry,
  listSuppressionEntries,
  isSuppressed,
} from '@/lib/marketing-automation/suppression-service';
import {
  checkFrequencyCap,
  recordOutboundStepEvent,
  WORKSPACE_FREQUENCY_CAP_DEFAULTS,
} from '@/lib/marketing-automation/frequency-cap-service';
import { publishEvent } from '@/lib/webhooks/outbound-webhook-service';
import { db } from '@/lib/db';

const mockDb = db as any;
const mockPublishEvent = publishEvent as unknown as ReturnType<typeof vi.fn>;

const now = new Date('2026-06-01T12:00:00Z');

const campaignRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'c1',
  userId: 'owner-1',
  orgId: 'org-1',
  name: 'Q3 outreach',
  status: 'active',
  entrySegmentId: 'seg-1',
  description: null,
  createdBy: 'owner-1',
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const stepRow = (position: number, stepType: string, config: Record<string, unknown>, overrides: Record<string, unknown> = {}) => ({
  id: `step-${position}`,
  campaignId: 'c1',
  position,
  stepType,
  config: JSON.stringify(config),
  suppressionEnforced: true,
  frequencyCapKey: null,
  ...overrides,
});

const membershipRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'm1',
  campaignId: 'c1',
  recordId: 'rec-1',
  contactRef: null,
  status: 'active',
  currentStepPosition: 0,
  stepEnteredAt: now,
  enteredAt: now,
  exitedAt: null,
  exitReason: null,
  ...overrides,
});

const fieldDefs = [
  { apiName: 'title', label: 'Title', fieldType: 'text', options: '[]', isRequired: true, validation: '{}' },
  { apiName: 'contact_email', label: 'Contact', fieldType: 'email', options: '[]', isRequired: false, validation: '{}' },
  { apiName: 'seniority', label: 'Seniority', fieldType: 'select', options: '["junior","senior"]', isRequired: false, validation: '{}' },
];

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.campaign.findFirst.mockResolvedValue(null);
  mockDb.campaign.findMany.mockResolvedValue([]);
  mockDb.campaign.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...campaignRow(),
    ...data,
  }));
  mockDb.campaign.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...campaignRow(),
    ...data,
  }));
  mockDb.campaignStep.findMany.mockResolvedValue([]);
  mockDb.campaignStep.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'step-x',
    ...data,
  }));
  mockDb.campaignStep.deleteMany.mockResolvedValue({ count: 0 });
  mockDb.campaignStep.count.mockResolvedValue(0);
  mockDb.campaignMembership.findFirst.mockResolvedValue(null);
  mockDb.campaignMembership.findMany.mockResolvedValue([]);
  mockDb.campaignMembership.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...membershipRow(),
    ...data,
  }));
  mockDb.campaignMembership.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...membershipRow(),
    ...data,
  }));
  mockDb.campaignMembership.count.mockResolvedValue(0);
  mockDb.suppressionEntry.findFirst.mockResolvedValue(null);
  mockDb.suppressionEntry.findMany.mockResolvedValue([]);
  mockDb.suppressionEntry.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'se-1',
    ...data,
  }));
  mockDb.suppressionEntry.delete.mockResolvedValue({});
  mockDb.suppressionEntry.count.mockResolvedValue(0);
  mockDb.auditLog.create.mockResolvedValue({});
  mockDb.auditLog.count.mockResolvedValue(0);
  mockDb.customObjectSegment.findUnique.mockResolvedValue(null);
  mockDb.customObject.findFirst.mockResolvedValue(null);
  mockDb.customObjectField.findMany.mockResolvedValue(fieldDefs);
  mockDb.customObjectRecord.findMany.mockResolvedValue([]);
  mockDb.task.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'task-1',
    ...data,
  }));
  mockDb.socialDraft.create.mockResolvedValue({});
  mockDb.webhookEndpoint.findMany.mockResolvedValue([]);
  mockDb.webhookDelivery.findFirst.mockResolvedValue(null);
  mockDb.webhookDelivery.create.mockResolvedValue({});
  mockPublishEvent.mockResolvedValue(undefined);
});

const validSteps = [
  { stepType: 'wait', config: { hours: 24 } },
  { stepType: 'approval_gate', config: { title: 'Human review' } },
];

// ── Campaign DDL: role matrix + naming ──────────────────────────────

describe('campaign DDL role matrix', () => {
  const create = (actorRole: string) =>
    createCampaign({
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: actorRole === 'owner' ? 'owner-1' : `${actorRole}-1`,
      actorRole,
      name: 'Q3 outreach',
      steps: validSteps,
    });

  it('owner and admin can create; member and viewer are forbidden', async () => {
    expect((await create('owner')).ok).toBe(true);
    expect((await create('admin')).ok).toBe(true);
    const member = await create('member');
    expect(member.ok).toBe(false);
    if (!member.ok) {
      expect(member.code).toBe('forbidden');
      expect(member.error).toContain('owners and admins');
    }
    const viewer = await create('viewer');
    expect(viewer.ok).toBe(false);
    if (!viewer.ok) expect(viewer.code).toBe('forbidden');
    expect(mockDb.campaign.create).toHaveBeenCalledTimes(2);
  });

  it('rejects blank and over-long names honestly', async () => {
    const blank = await createCampaign({
      userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner', name: '   ',
    });
    expect(blank.ok).toBe(false);
    if (!blank.ok) expect(blank.code).toBe('validation');

    const tooLong = await createCampaign({
      userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      name: 'x'.repeat(101), steps: validSteps,
    });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.code).toBe('validation');
  });

  it('rejects a duplicate name in the same scope with conflict', async () => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow());
    const res = await createCampaign({
      userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      name: 'Q3 outreach', steps: validSteps,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('conflict');
      expect(res.error).toContain('already exists');
    }
  });

  it('creates in draft with audited campaign_created and persisted steps', async () => {
    const res = await createCampaign({
      userId: 'owner-1', orgId: 'org-1', actorId: 'admin-1', actorRole: 'admin',
      name: 'Q3 outreach', steps: validSteps, description: '  ',
    });
    expect(res.ok).toBe(true);
    const campaignData = mockDb.campaign.create.mock.calls[0][0].data;
    expect(campaignData.status).toBe('draft');
    expect(campaignData.description).toBe(null); // blank description stays null
    expect(mockDb.campaignStep.create).toHaveBeenCalledTimes(2);
    expect(mockDb.campaignStep.create.mock.calls[0][0].data.position).toBe(0);
    expect(mockDb.campaignStep.create.mock.calls[1][0].data.position).toBe(1);
    const audit = mockDb.auditLog.create.mock.calls.find((c: any[]) => c[0].data.action === 'campaign_created');
    expect(audit).toBeTruthy();
  });

  it('rejects an entry segment that does not resolve in scope (cross-tenant → not_found)', async () => {
    mockDb.customObjectSegment.findUnique.mockResolvedValue({
      id: 'seg-9', objectId: 'obj-other', filters: '[]', name: 'S', createdBy: 'x',
    });
    const res = await createCampaign({
      userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      name: 'Q3 outreach', steps: validSteps, entrySegmentId: 'seg-9',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });

  it('accepts an in-scope entry segment', async () => {
    mockDb.customObjectSegment.findUnique.mockResolvedValue({
      id: 'seg-1', objectId: 'obj-1', filters: '[]', name: 'S', createdBy: 'owner-1',
    });
    mockDb.customObject.findFirst.mockResolvedValue({ id: 'obj-1', userId: 'owner-1', orgId: 'org-1' });
    const res = await createCampaign({
      userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      name: 'Q3 outreach', steps: validSteps, entrySegmentId: 'seg-1',
    });
    expect(res.ok).toBe(true);
    expect(mockDb.campaign.create.mock.calls[0][0].data.entrySegmentId).toBe('seg-1');
  });
});

// ── Step config validation matrix ──────────────────────────────────

describe('step config validation per type', () => {
  const createWithSteps = async (steps: unknown[]) =>
    createCampaign({
      userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      name: 'Q3 outreach', steps: steps as never[],
    });

  it('wait: hours must be an integer 1-720', async () => {
    expect((await createWithSteps([{ stepType: 'wait', config: { hours: 0 } }])).ok).toBe(false);
    expect((await createWithSteps([{ stepType: 'wait', config: { hours: 721 } }])).ok).toBe(false);
    expect((await createWithSteps([{ stepType: 'wait', config: { hours: 1.5 } }])).ok).toBe(false);
    expect((await createWithSteps([{ stepType: 'wait', config: { hours: 720 } }])).ok).toBe(true);
  });

  it('approval_gate: title required, message optional but bounded', async () => {
    expect((await createWithSteps([{ stepType: 'approval_gate', config: { message: 'hi' } }])).ok).toBe(false);
    expect(
      (await createWithSteps([{ stepType: 'approval_gate', config: { title: 'T', message: 'x'.repeat(2001) } }])).ok
    ).toBe(false);
    expect((await createWithSteps([{ stepType: 'approval_gate', config: { title: 'T', message: 'ok' } }])).ok).toBe(true);
  });

  it('email_draft: subject 1-200, body 1-20000', async () => {
    expect((await createWithSteps([{ stepType: 'email_draft', config: { body: 'b' } }])).ok).toBe(false);
    expect(
      (await createWithSteps([{ stepType: 'email_draft', config: { subject: 's'.repeat(201), body: 'b' } }])).ok
    ).toBe(false);
    expect(
      (await createWithSteps([{ stepType: 'email_draft', config: { subject: 's', body: 'x'.repeat(20001) } }])).ok
    ).toBe(false);
    expect((await createWithSteps([{ stepType: 'email_draft', config: { subject: 's', body: 'b' } }])).ok).toBe(true);
  });

  it('social_draft: platform enum + NEW-03 platform limits (instagram 1000, global 3000)', async () => {
    expect(
      (await createWithSteps([{ stepType: 'social_draft', config: { platform: 'twitter', content: 'hi' } }])).ok
    ).toBe(false);
    // instagram's widest limit is 1000 chars → over-limit is rejected
    const instagramRes = await createWithSteps([
      { stepType: 'social_draft', config: { platform: 'instagram', content: 'x'.repeat(1001) } },
    ]);
    expect(instagramRes.ok).toBe(false);
    if (!instagramRes.ok) expect(instagramRes.error).toContain('instagram');
    // linkedin's widest limit is 8000 → the global 3000 cap binds first
    const linkedinRes = await createWithSteps([
      { stepType: 'social_draft', config: { platform: 'linkedin', content: 'x'.repeat(3001) } },
    ]);
    expect(linkedinRes.ok).toBe(false);
    expect(
      (await createWithSteps([{ stepType: 'social_draft', config: { platform: 'linkedin', content: 'x'.repeat(3000) } }])).ok
    ).toBe(true);
    expect(
      (await createWithSteps([{ stepType: 'social_draft', config: { platform: 'instagram', content: 'ok' } }])).ok
    ).toBe(true);
  });

  it('task: title required; webhook: event must use the existing vocabulary', async () => {
    expect((await createWithSteps([{ stepType: 'task', config: { description: 'd' } }])).ok).toBe(false);
    expect((await createWithSteps([{ stepType: 'task', config: { title: 'Follow up' } }])).ok).toBe(true);
    expect((await createWithSteps([{ stepType: 'webhook', config: { event: 'campaign.step.webhook' } }])).ok).toBe(false);
    expect((await createWithSteps([{ stepType: 'webhook', config: { event: 'lead.created' } }])).ok).toBe(true);
  });

  it('rejects unknown stepTypes and unknown config keys', async () => {
    expect((await createWithSteps([{ stepType: 'send_email', config: {} }])).ok).toBe(false);
    expect((await createWithSteps([{ stepType: 'wait', config: { hours: 5, extra: 1 } }])).ok).toBe(false);
  });

  it('rejects position gaps and duplicates; auto-assigns when no positions are given', async () => {
    const gap = await createWithSteps([
      { stepType: 'wait', config: { hours: 5 }, position: 0 },
      { stepType: 'task', config: { title: 'T' }, position: 2 },
    ]);
    expect(gap.ok).toBe(false);
    if (!gap.ok) expect(gap.error).toContain('no gaps');

    const duplicate = await createWithSteps([
      { stepType: 'wait', config: { hours: 5 }, position: 0 },
      { stepType: 'task', config: { title: 'T' }, position: 0 },
    ]);
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.error).toContain('duplicates');

    const ok = await createWithSteps([
      { stepType: 'wait', config: { hours: 5 }, position: 1 },
      { stepType: 'task', config: { title: 'T' }, position: 0 },
    ]);
    expect(ok.ok).toBe(true);
    // Explicit positions are respected even out of array order
    // (steps are persisted in position order: task@0, wait@1).
    const okCreates = mockDb.campaignStep.create.mock.calls.slice(-2);
    expect(okCreates[0][0].data.position).toBe(0);
    expect(okCreates[1][0].data.position).toBe(1);

    // Array order = position when no positions are provided.
    const auto = await createWithSteps([
      { stepType: 'wait', config: { hours: 5 } },
      { stepType: 'task', config: { title: 'T' } },
    ]);
    expect(auto.ok).toBe(true);
    const autoCreates = mockDb.campaignStep.create.mock.calls.slice(-2);
    expect(autoCreates[0][0].data.position).toBe(0);
    expect(autoCreates[1][0].data.position).toBe(1);
  });
});

// ── Status transitions ─────────────────────────────────────────────

describe('campaign status transitions', () => {
  const patch = (action: string) =>
    updateCampaign({
      campaignId: 'c1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'owner-1',
      actorRole: 'owner',
      action,
    });

  beforeEach(() => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'draft', entrySegmentId: 'seg-1' }));
    mockDb.campaignStep.count.mockResolvedValue(2);
  });

  it('activate requires an entry segment and at least one step', async () => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'draft', entrySegmentId: null }));
    const noSegment = await updateCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      action: 'activate',
    });
    expect(noSegment.ok).toBe(false);
    if (!noSegment.ok) {
      expect(noSegment.code).toBe('validation');
      expect(noSegment.error).toContain('entry segment');
    }

    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'draft', entrySegmentId: 'seg-1' }));
    mockDb.campaignStep.count.mockResolvedValue(0);
    const noSteps = await updateCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      action: 'activate',
    });
    expect(noSteps.ok).toBe(false);
    if (!noSteps.ok) {
      expect(noSteps.code).toBe('validation');
      expect(noSteps.error).toContain('at least one step');
    }
  });

  it('draft→active audits campaign_activated', async () => {
    const res = await patch('activate');
    expect(res.ok).toBe(true);
    expect(mockDb.campaign.update.mock.calls[0][0].data.status).toBe('active');
    const audit = mockDb.auditLog.create.mock.calls.find((c: any[]) => c[0].data.action === 'campaign_activated');
    expect(audit).toBeTruthy();
  });

  it('only valid transitions are accepted (pause from draft → validation)', async () => {
    const bad = await patch('pause');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe('validation');

    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'active' }));
    const paused = await patch('pause');
    expect(paused.ok).toBe(true);
    expect(mockDb.auditLog.create.mock.calls.some((c: any[]) => c[0].data.action === 'campaign_paused')).toBe(true);

    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'paused' }));
    const resumed = await patch('resume');
    expect(resumed.ok).toBe(true);
    expect(mockDb.auditLog.create.mock.calls.some((c: any[]) => c[0].data.action === 'campaign_reactivated')).toBe(true);

    const archived = await patch('archive');
    expect(archived.ok).toBe(true);
    expect(mockDb.auditLog.create.mock.calls.some((c: any[]) => c[0].data.action === 'campaign_archived')).toBe(true);
  });

  it('members cannot mutate campaigns (DDL gate)', async () => {
    const res = await updateCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'member-1', actorRole: 'member',
      action: 'pause',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
  });
});

// ── Enrollment ─────────────────────────────────────────────────────

describe('enrollMembers', () => {
  const enroll = () =>
    enrollMembers({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
    });

  const record = (id: string, dataValues: Record<string, unknown>, overrides: Record<string, unknown> = {}) => ({
    id,
    objectId: 'obj-1',
    userId: 'owner-1',
    orgId: 'org-1',
    dataValues: JSON.stringify(dataValues),
    createdBy: 'owner-1',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });

  beforeEach(() => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'draft', entrySegmentId: 'seg-1' }));
    mockDb.customObjectSegment.findUnique.mockResolvedValue({
      id: 'seg-1', objectId: 'obj-1', name: 'Seniors', filters: '[]', createdBy: 'owner-1',
    });
    mockDb.customObject.findFirst.mockResolvedValue({
      id: 'obj-1', userId: 'owner-1', orgId: 'org-1', primaryField: 'contact_email',
    });
  });

  it('requires an entry segment', async () => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ entrySegmentId: null }));
    const res = await enroll();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('entry segment');
    }
  });

  it('evaluates the segment filters in memory (bounded take) and derives email-shaped contactRefs', async () => {
    mockDb.customObjectSegment.findUnique.mockResolvedValue({
      id: 'seg-1', objectId: 'obj-1', name: 'Seniors',
      filters: JSON.stringify([{ field: 'seniority', op: 'eq', value: 'senior' }]),
      createdBy: 'owner-1',
    });
    mockDb.customObjectRecord.findMany.mockResolvedValue([
      record('r1', { title: 'A', contact_email: 'One@Example.COM', seniority: 'senior' }),
      record('r2', { title: 'B', contact_email: 'two@example.com', seniority: 'junior' }),
      record('r3', { title: 'C', contact_email: 'three@example.com', seniority: 'senior' }),
    ]);
    const res = await enroll();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.matched).toBe(2);
      expect(res.enrolled).toBe(2);
    }
    // Bounded scan: take is MAX_ENROLL_SCAN + 1
    expect(mockDb.customObjectRecord.findMany.mock.calls[0][0].take).toBe(10_001);
    const first = mockDb.campaignMembership.create.mock.calls[0][0].data;
    expect(first.recordId).toBe('r1');
    expect(first.contactRef).toBe('one@example.com'); // normalized lowercase
    expect(first.status).toBe('active');
    expect(first.currentStepPosition).toBe(0);
  });

  it('is idempotent: existing (campaignId, recordId) memberships are skipped', async () => {
    mockDb.customObjectRecord.findMany.mockResolvedValue([
      record('r1', { title: 'A', contact_email: 'one@example.com', seniority: 'senior' }),
    ]);
    mockDb.campaignMembership.findMany.mockResolvedValue([{ recordId: 'r1' }]);
    const res = await enroll();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.enrolled).toBe(0);
      expect(res.skippedExisting).toBe(1);
    }
    expect(mockDb.campaignMembership.create).not.toHaveBeenCalled();
  });

  it('never fabricates a contactRef: non-email primaryField → null', async () => {
    mockDb.customObject.findFirst.mockResolvedValue({
      id: 'obj-1', userId: 'owner-1', orgId: 'org-1', primaryField: 'title',
    });
    mockDb.customObjectRecord.findMany.mockResolvedValue([
      record('r1', { title: 'Not an email', seniority: 'senior' }),
    ]);
    const res = await enroll();
    expect(res.ok).toBe(true);
    expect(mockDb.campaignMembership.create.mock.calls[0][0].data.contactRef).toBe(null);
  });

  it('refuses honestly when the object exceeds the bounded enrollment scan', async () => {
    const rows = Array.from({ length: 10_001 }, (_, i) => record(`r${i}`, { title: 'x', seniority: 'senior' }));
    mockDb.customObjectRecord.findMany.mockResolvedValue(rows);
    const res = await enroll();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('too_large');
      expect(res.error).toContain('10000');
    }
    expect(mockDb.campaignMembership.create).not.toHaveBeenCalled();
  });

  it('cross-tenant segment/object → not_found, nothing enrolled', async () => {
    mockDb.customObject.findFirst.mockResolvedValue(null);
    const res = await enroll();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
    expect(mockDb.campaignMembership.create).not.toHaveBeenCalled();
  });
});

// ── Engine: suppression ────────────────────────────────────────────

describe('advanceCampaign: suppression exits before ANY step executes', () => {
  it('a suppressed contact exits suppressed and no task/webhook side effect happens', async () => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'active' }));
    mockDb.campaignStep.findMany.mockResolvedValue([stepRow(0, 'task', { title: 'Follow up' })]);
    mockDb.campaignMembership.findMany.mockResolvedValue([
      membershipRow({ contactRef: 'sup@example.com' }),
    ]);
    mockDb.suppressionEntry.findFirst.mockResolvedValue({ id: 'se-1', contactRef: 'sup@example.com' });

    const res = await advanceCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      opts: { now },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.report.outcomes['suppressed']).toBe(1);
      expect(res.report.memberships[0].outcome).toBe('suppressed');
    }
    const updateData = mockDb.campaignMembership.update.mock.calls[0][0].data;
    expect(updateData.status).toBe('exited');
    expect(updateData.exitReason).toBe('suppressed');
    expect(updateData.exitedAt).toEqual(now);
    // NO step executed:
    expect(mockDb.task.create).not.toHaveBeenCalled();
    expect(mockPublishEvent).not.toHaveBeenCalled();
    expect(mockDb.socialDraft.create).not.toHaveBeenCalled();
    const audit = mockDb.auditLog.create.mock.calls.find(
      (c: any[]) => c[0].data.action === 'campaign_membership_suppressed'
    );
    expect(audit).toBeTruthy();
  });

  it('suppression respects per-step suppressionEnforced=false', async () => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'active' }));
    mockDb.campaignStep.findMany.mockResolvedValue([
      stepRow(0, 'task', { title: 'Follow up' }, { suppressionEnforced: false }),
    ]);
    mockDb.campaignMembership.findMany.mockResolvedValue([
      membershipRow({ contactRef: 'sup@example.com' }),
    ]);
    mockDb.suppressionEntry.findFirst.mockResolvedValue({ id: 'se-1' });

    const res = await advanceCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      opts: { now },
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.report.outcomes['suppressed']).toBeUndefined();
    expect(mockDb.task.create).toHaveBeenCalledTimes(1);
  });
});

// ── Engine: frequency cap ──────────────────────────────────────────

describe('advanceCampaign: engine-level frequency cap (audit-log-backed)', () => {
  beforeEach(() => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'active' }));
    mockDb.campaignStep.findMany.mockResolvedValue([
      stepRow(0, 'email_draft', { subject: 'Hi', body: 'Hello' }),
    ]);
    mockDb.campaignMembership.findMany.mockResolvedValue([
      membershipRow({ contactRef: 'lead@example.com' }),
    ]);
  });

  it('counts outbound executions via the audit log (action + contactRef marker + window)', async () => {
    await checkFrequencyCap({ scope: { userId: 'owner-1', orgId: 'org-1' }, contactRef: 'lead@example.com' });
    const where = mockDb.auditLog.count.mock.calls[0][0].where;
    expect(where.action).toBe('campaign_outbound_step');
    expect(where.userId).toBe('owner-1');
    expect(where.details).toEqual({ contains: `"contactRef":"lead@example.com"` });
    expect(where.createdAt.gte).toBeInstanceOf(Date);
  });

  it('a per-step key narrows the count lane via an AND contains', async () => {
    await checkFrequencyCap({
      scope: { userId: 'owner-1', orgId: 'org-1' },
      contactRef: 'lead@example.com',
      key: 'outreach',
    });
    const where = mockDb.auditLog.count.mock.calls[0][0].where;
    expect(where.AND).toEqual([{ details: { contains: '"key":"outreach"' } }]);
  });

  it('contact at cap exits frequency_capped with a campaign_outbound_step_blocked audit row', async () => {
    mockDb.auditLog.count.mockResolvedValue(WORKSPACE_FREQUENCY_CAP_DEFAULTS.maxOutboundStepsPerContactPerWindow);
    const res = await advanceCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      opts: { now },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.report.outcomes['frequency_capped']).toBe(1);
      expect(res.report.frequencyCapDefaults).toEqual({
        maxOutboundStepsPerContactPerWindow: 3,
        windowDays: 7,
      });
      expect(typeof res.report.pendingOwnerDecision).toBe('string');
    }
    const updateData = mockDb.campaignMembership.update.mock.calls[0][0].data;
    expect(updateData.status).toBe('exited');
    expect(updateData.exitReason).toBe('frequency_capped');
    const blocked = mockDb.auditLog.create.mock.calls.find(
      (c: any[]) => c[0].data.action === 'campaign_outbound_step_blocked'
    );
    expect(blocked).toBeTruthy();
    expect(JSON.parse(blocked![0].data.details)).toMatchObject({
      contactRef: 'lead@example.com',
      used: 3,
      cap: 3,
    });
    // No outbound event was recorded for the blocked attempt.
    expect(
      mockDb.auditLog.create.mock.calls.some((c: any[]) => c[0].data.action === 'campaign_outbound_step')
    ).toBe(false);
    // And nothing was parked or sent.
    expect(mockDb.campaignMembership.update.mock.calls[0][0].data.status).not.toBe('awaiting_approval');
  });

  it('a contact below the cap executes the outbound step (event recorded) and parks', async () => {
    mockDb.auditLog.count.mockResolvedValue(2);
    const res = await advanceCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      opts: { now },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.report.outcomes['awaiting_outbound_approval']).toBe(1);
      const detail = res.report.memberships[0].detail as Record<string, unknown>;
      expect(detail.pendingHumanAction).toBe('email_draft');
      expect(detail.draft_prepared).toBe(false);
      expect(String(detail.reason)).toContain('no autonomous send');
    }
    const updateData = mockDb.campaignMembership.update.mock.calls[0][0].data;
    expect(updateData.status).toBe('awaiting_approval');
    const event = mockDb.auditLog.create.mock.calls.find(
      (c: any[]) => c[0].data.action === 'campaign_outbound_step'
    );
    expect(event).toBeTruthy();
    expect(event![0].data.userId).toBe('owner-1'); // scope owner — stable across admins
    expect(JSON.parse(event![0].data.details)).toMatchObject({
      contactRef: 'lead@example.com',
      campaignId: 'c1',
    });
  });

  it('the engine-level cap is configurable per call', async () => {
    mockDb.auditLog.count.mockResolvedValue(1); // used=1, custom cap=1 → blocked
    const res = await advanceCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      opts: { now, maxOutboundStepsPerContactPerWindow: 1, windowDays: 30 },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.report.outcomes['frequency_capped']).toBe(1);
      expect(res.report.frequencyCapDefaults.maxOutboundStepsPerContactPerWindow).toBe(1);
      expect(res.report.frequencyCapDefaults.windowDays).toBe(30);
    }
  });
});

// ── Engine: outbound parking (NO send, NO draft of any kind) ───────

describe('advanceCampaign: outbound steps park, never send', () => {
  it('email_draft and social_draft park in awaiting_approval with zero side effects', async () => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'active' }));
    mockDb.campaignStep.findMany.mockResolvedValue([
      stepRow(0, 'social_draft', { platform: 'linkedin', content: 'hello' }),
    ]);
    mockDb.campaignMembership.findMany.mockResolvedValue([
      membershipRow({ contactRef: 'lead@example.com' }),
    ]);

    const res = await advanceCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      opts: { now },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.report.outcomes['awaiting_outbound_approval']).toBe(1);
      const detail = res.report.memberships[0].detail as Record<string, unknown>;
      expect(detail.draftLibrary).toContain('NEW-03');
    }
    expect(mockDb.campaignMembership.update.mock.calls[0][0].data.status).toBe('awaiting_approval');
    // NO draft creation of ANY kind, no webhook, no task:
    expect(mockDb.socialDraft.create).not.toHaveBeenCalled();
    expect(mockPublishEvent).not.toHaveBeenCalled();
    expect(mockDb.task.create).not.toHaveBeenCalled();
  });

  it('re-running the engine on a parked membership does not double-count the cap', async () => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'active' }));
    mockDb.campaignStep.findMany.mockResolvedValue([
      stepRow(0, 'email_draft', { subject: 'Hi', body: 'x' }),
    ]);
    mockDb.campaignMembership.findMany.mockResolvedValue([
      membershipRow({ contactRef: 'lead@example.com', status: 'awaiting_approval' }),
    ]);

    const res = await advanceCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      opts: { now },
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.report.outcomes['awaiting_outbound_approval']).toBe(1);
    // No mutation, no new outbound event:
    expect(mockDb.campaignMembership.update).not.toHaveBeenCalled();
    expect(
      mockDb.auditLog.create.mock.calls.some((c: any[]) => c[0].data.action === 'campaign_outbound_step')
    ).toBe(false);
  });
});

// ── Engine: steps ──────────────────────────────────────────────────

describe('advanceCampaign: step execution', () => {
  it('wait advances only after the configured hours have elapsed', async () => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'active' }));
    mockDb.campaignStep.findMany.mockResolvedValue([stepRow(0, 'wait', { hours: 3 })]);
    mockDb.campaignMembership.findMany.mockResolvedValue([
      membershipRow({ stepEnteredAt: new Date('2026-06-01T10:30:00Z') }), // 1.5h ago
    ]);

    const waiting = await advanceCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      opts: { now },
    });
    expect(waiting.ok).toBe(true);
    if (waiting.ok) expect(waiting.report.outcomes['waiting']).toBe(1);
    expect(mockDb.campaignMembership.update).not.toHaveBeenCalled();

    mockDb.campaignMembership.findMany.mockResolvedValue([
      membershipRow({ stepEnteredAt: new Date('2026-06-01T10:30:00Z') }),
    ]);
    mockDb.campaignStep.findMany.mockResolvedValue([
      stepRow(0, 'wait', { hours: 1 }),
      stepRow(1, 'task', { title: 'Follow up' }),
    ]);
    const advanced = await advanceCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      opts: { now },
    });
    expect(advanced.ok).toBe(true);
    if (advanced.ok) expect(advanced.report.outcomes['advanced']).toBe(1);
    const updateData = mockDb.campaignMembership.update.mock.calls[0][0].data;
    expect(updateData.currentStepPosition).toBe(1);
    expect(updateData.stepEnteredAt).toEqual(now);
  });

  it('approval gates park the membership in awaiting_approval', async () => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'active' }));
    mockDb.campaignStep.findMany.mockResolvedValue([
      stepRow(0, 'approval_gate', { title: 'Human review' }),
    ]);
    mockDb.campaignMembership.findMany.mockResolvedValue([membershipRow()]);

    const res = await advanceCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      opts: { now },
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.report.outcomes['awaiting_approval']).toBe(1);
    expect(mockDb.campaignMembership.update.mock.calls[0][0].data.status).toBe('awaiting_approval');
  });

  it('task steps create a REAL task and complete the journey past the last step', async () => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'active' }));
    mockDb.campaignStep.findMany.mockResolvedValue([
      stepRow(0, 'task', { title: 'Follow up', description: 'call them' }),
    ]);
    mockDb.campaignMembership.findMany.mockResolvedValue([membershipRow()]);

    const res = await advanceCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      opts: { now },
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.report.outcomes['completed']).toBe(1);

    const taskData = mockDb.task.create.mock.calls[0][0].data;
    expect(taskData.title).toBe('Follow up');
    expect(taskData.userId).toBe('owner-1'); // scope owner
    expect(taskData.orgId).toBe('org-1');
    expect(taskData.status).toBe('open');

    const updateData = mockDb.campaignMembership.update.mock.calls[0][0].data;
    expect(updateData.status).toBe('exited');
    expect(updateData.exitReason).toBe('completed');
    expect(updateData.exitedAt).toEqual(now);
  });

  it('webhook steps reuse the existing outbound webhook enqueue', async () => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'active' }));
    mockDb.campaignStep.findMany.mockResolvedValue([
      stepRow(0, 'webhook', { event: 'lead.created' }),
      stepRow(1, 'task', { title: 'Follow up' }),
    ]);
    mockDb.campaignMembership.findMany.mockResolvedValue([membershipRow()]);

    const res = await advanceCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      opts: { now },
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.report.outcomes['webhook_enqueued']).toBe(1);
    expect(mockPublishEvent).toHaveBeenCalledTimes(1);
    const call = mockPublishEvent.mock.calls[0][0];
    expect(call.userId).toBe('owner-1');
    expect(call.eventType).toBe('lead.created');
    expect(call.payload.campaignId).toBe('c1');
  });

  it('a paused campaign parks its memberships without mutating them', async () => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'paused' }));
    mockDb.campaignStep.findMany.mockResolvedValue([stepRow(0, 'task', { title: 'Follow up' })]);
    mockDb.campaignMembership.findMany.mockResolvedValue([
      membershipRow({ id: 'm1' }),
      membershipRow({ id: 'm2', recordId: 'rec-2' }),
    ]);

    const res = await advanceCampaign({
      campaignId: 'c1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      opts: { now },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.report.outcomes['skipped_campaign_paused']).toBe(2);
      expect(res.report.skippedCampaignPaused).toEqual(['m1', 'm2']);
      expect(res.report.mutated).toBe(0);
    }
    expect(mockDb.campaignMembership.update).not.toHaveBeenCalled();
    expect(mockDb.task.create).not.toHaveBeenCalled();
    expect(mockPublishEvent).not.toHaveBeenCalled();
  });
});

// ── Approval ──────────────────────────────────────────────────────

describe('approveStep', () => {
  beforeEach(() => {
    mockDb.campaign.findFirst.mockResolvedValue(campaignRow({ status: 'active' }));
    mockDb.campaignMembership.findFirst.mockResolvedValue(
      membershipRow({ id: 'm1', status: 'awaiting_approval', currentStepPosition: 0 })
    );
  });

  it('the approver is the SESSION actor; members are forbidden', async () => {
    const res = await approveStep({
      campaignId: 'c1', membershipId: 'm1',
      userId: 'owner-1', orgId: 'org-1', actorId: 'member-1', actorRole: 'member',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('forbidden');
      expect(res.error).toContain('owners and admins');
    }
    expect(mockDb.campaignMembership.update).not.toHaveBeenCalled();
  });

  it('an owner approving an approval_gate advances the membership (audit carries the approver id)', async () => {
    mockDb.campaignStep.findMany.mockResolvedValue([
      stepRow(0, 'approval_gate', { title: 'Human review' }),
      stepRow(1, 'task', { title: 'Follow up' }),
    ]);
    const res = await approveStep({
      campaignId: 'c1', membershipId: 'm1',
      userId: 'owner-1', orgId: 'org-1', actorId: 'admin-1', actorRole: 'admin',
    });
    expect(res.ok).toBe(true);
    const updateData = mockDb.campaignMembership.update.mock.calls[0][0].data;
    expect(updateData.status).toBe('active');
    expect(updateData.currentStepPosition).toBe(1);
    expect(updateData.stepEnteredAt).toBeInstanceOf(Date);

    const audit = mockDb.auditLog.create.mock.calls.find(
      (c: any[]) => c[0].data.action === 'campaign_step_approved'
    );
    expect(audit).toBeTruthy();
    const details = JSON.parse(audit![0].data.details);
    expect(details.approverId).toBe('admin-1'); // from the session actor
    expect(details.stepType).toBe('approval_gate');
  });

  it('approving a parked email_draft advances past the outbound step; last step completes the journey', async () => {
    mockDb.campaignStep.findMany.mockResolvedValue([
      stepRow(0, 'email_draft', { subject: 'Hi', body: 'x' }),
    ]);
    const res = await approveStep({
      campaignId: 'c1', membershipId: 'm1',
      userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.completed).toBe(true);
    const updateData = mockDb.campaignMembership.update.mock.calls[0][0].data;
    expect(updateData.status).toBe('exited');
    expect(updateData.exitReason).toBe('completed');
  });

  it('rejects approving a membership that is not parked', async () => {
    mockDb.campaignMembership.findFirst.mockResolvedValue(membershipRow({ status: 'active' }));
    const res = await approveStep({
      campaignId: 'c1', membershipId: 'm1',
      userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('awaiting_approval');
    }
  });
});

// ── Suppression list service ──────────────────────────────────────

describe('suppression list', () => {
  const add = (contactRef: unknown, reason: unknown = 'bounced', actorRole = 'owner') =>
    addSuppressionEntry({
      userId: 'owner-1', orgId: 'org-1', actorId: actorRole === 'owner' ? 'owner-1' : `${actorRole}-1`,
      actorRole, contactRef: contactRef as string, reason: reason as string,
    });

  it('is owner/admin only', async () => {
    const member = await add('a@b.com', 'bounced', 'member');
    expect(member.ok).toBe(false);
    if (!member.ok) expect(member.code).toBe('forbidden');
    expect((await add('a@b.com', 'bounced', 'admin')).ok).toBe(true);
  });

  it('validates contactRef shape (email or opaque token) and normalizes to lowercase', async () => {
    expect((await add('   ')).ok).toBe(false);
    expect((await add('bad email@x')).ok).toBe(false);
    expect((await add('weird"ref@x.com')).ok).toBe(false);
    expect((await add('LEAD-123')).ok).toBe(true);
    expect(mockDb.suppressionEntry.create.mock.calls[0][0].data.contactRef).toBe('lead-123');

    expect((await add('  Mixed@Example.COM  ')).ok).toBe(true);
    expect(mockDb.suppressionEntry.create.mock.calls[1][0].data.contactRef).toBe('mixed@example.com');
  });

  it('validates reason length 1-200', async () => {
    expect((await add('a@b.com', '')).ok).toBe(false);
    expect((await add('a@b.com', 'x'.repeat(201))).ok).toBe(false);
    expect((await add('a@b.com', 'requested')).ok).toBe(true);
  });

  it('re-adding an existing contactRef is ok with alreadySuppressed (upsert semantics)', async () => {
    mockDb.suppressionEntry.findFirst.mockResolvedValue({ id: 'se-1', contactRef: 'a@b.com' });
    const res = await add('a@b.com');
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.alreadySuppressed).toBe(true);
    expect(mockDb.suppressionEntry.create).not.toHaveBeenCalled();
  });

  it('removal is scoped, audited and honest about missing entries', async () => {
    mockDb.suppressionEntry.findFirst.mockResolvedValue(null);
    const missing = await removeSuppressionEntry({
      entryId: 'se-404', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('not_found');

    mockDb.suppressionEntry.findFirst.mockResolvedValue({ id: 'se-1', contactRef: 'a@b.com', userId: 'owner-1', orgId: 'org-1' });
    const res = await removeSuppressionEntry({
      entryId: 'se-1', userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
    });
    expect(res.ok).toBe(true);
    expect(mockDb.suppressionEntry.delete).toHaveBeenCalledWith({ where: { id: 'se-1' } });
    const audit = mockDb.auditLog.create.mock.calls.find(
      (c: any[]) => c[0].data.action === 'suppression_list_updated'
    );
    expect(audit).toBeTruthy();
    expect(JSON.parse(audit![0].data.details)).toMatchObject({ change: 'removed', contactRef: 'a@b.com' });
  });

  it('list is bounded to 100 per page; isSuppressed normalizes the lookup', async () => {
    mockDb.suppressionEntry.count.mockResolvedValue(250);
    mockDb.suppressionEntry.findMany.mockResolvedValue([{ id: 'se-1' }]);
    const res = await listSuppressionEntries({
      userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      limit: '500', offset: '10',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.limit).toBe(100);
      expect(res.total).toBe(250);
    }
    expect(mockDb.suppressionEntry.findMany.mock.calls[0][0].take).toBe(100);
    expect(mockDb.suppressionEntry.findMany.mock.calls[0][0].skip).toBe(10);

    mockDb.suppressionEntry.findFirst.mockResolvedValue({ id: 'se-1' });
    expect(await isSuppressed({ userId: 'owner-1', orgId: 'org-1' }, '  A@B.COM ')).toBe(true);
    const where = mockDb.suppressionEntry.findFirst.mock.calls.at(-1)[0].where;
    expect(where).toEqual({ userId: 'owner-1', orgId: 'org-1', contactRef: 'a@b.com' });
  });
});

// ── Frequency cap service (direct) ─────────────────────────────────

describe('checkFrequencyCap / recordOutboundStepEvent (direct)', () => {
  it('returns usage vs cap with the pending-owner-decision disclosure', async () => {
    mockDb.auditLog.count.mockResolvedValue(2);
    const res = await checkFrequencyCap({
      scope: { userId: 'owner-1', orgId: 'org-1' },
      contactRef: 'lead@example.com',
    });
    expect(res).toEqual({
      allowed: true,
      used: 2,
      cap: 3,
      windowDays: 7,
      pendingOwnerDecision: WORKSPACE_FREQUENCY_CAP_DEFAULTS.pendingOwnerDecision,
    });

    mockDb.auditLog.count.mockResolvedValue(3);
    const blocked = await checkFrequencyCap({
      scope: { userId: 'owner-1', orgId: 'org-1' },
      contactRef: 'lead@example.com',
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.used).toBe(3);
  });

  it('records the outbound event with the scope owner id (stable across admins)', async () => {
    await recordOutboundStepEvent({
      scope: { userId: 'owner-1', orgId: 'org-1' },
      contactRef: 'lead@example.com',
      campaignId: 'c1',
      membershipId: 'm1',
      key: 'outreach',
      triggeredBy: 'admin-1',
    });
    const data = mockDb.auditLog.create.mock.calls[0][0].data;
    expect(data.action).toBe('campaign_outbound_step');
    expect(data.userId).toBe('owner-1');
    expect(JSON.parse(data.details)).toMatchObject({
      contactRef: 'lead@example.com',
      campaignId: 'c1',
      key: 'outreach',
      triggeredBy: 'admin-1',
    });
  });
});
