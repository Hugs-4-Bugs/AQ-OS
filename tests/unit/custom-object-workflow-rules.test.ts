// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Custom Object Workflow Rules (NEW-11 S2)
// Covers: the rule DDL permission matrix, apiName rules (regex,
// reserved words, per-object uniqueness), trigger/condition/action
// validation against real field definitions (including the
// approval-policy rejection of outbound-message actions), the rule
// engine (trigger matching, loop guard, rate cap, ordered action
// execution with per-action outcomes), awaiting_approval parking for
// approval_request/email_draft with NO send of any kind, failure
// honesty (failing actions → status failed), the never-throw engine
// contract, and the record-service integration hook.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    organization: { findUnique: vi.fn() },
    orgMember: { findFirst: vi.fn() },
    customObject: { findFirst: vi.fn(), findMany: vi.fn() },
    customObjectField: { findMany: vi.fn() },
    customObjectRecord: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
      delete: vi.fn(),
    },
    customObjectWorkflowRule: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    customObjectWorkflowRun: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
    },
    task: { create: vi.fn() },
    outreachMessage: { create: vi.fn() },
    webhookEndpoint: { findMany: vi.fn() },
    webhookDelivery: { findFirst: vi.fn(), create: vi.fn() },
    auditLog: { create: vi.fn() },
  },
}));

vi.mock('@/lib/notification-service', () => ({
  createNotificationOnce: vi.fn().mockResolvedValue({ id: 'notif-1', duplicate: false }),
}));

import {
  createRule,
  updateRule,
  deleteRule,
  listRules,
  listRuns,
  runRulesForRecord,
} from '@/lib/custom-objects/workflow-rule-service';
import { createRecord } from '@/lib/custom-objects/record-service';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { createNotificationOnce } from '@/lib/notification-service';
import { db } from '@/lib/db';

const mockDb = db as any;
const mockCreateNotificationOnce = createNotificationOnce as any;

/** Find one auditLog.create call by action name; returns its `data` payload. */
const findAudit = (
  action: string
): { action: string; details?: string | null; resourceId?: string | null } | undefined => {
  const call = mockDb.auditLog.create.mock.calls.find(
    (c: unknown[]) => (c[0] as { data?: { action?: string } }).data?.action === action
  ) as unknown[] | undefined;
  return call
    ? ((call[0] as { data: { action: string; details?: string | null } }).data as {
        action: string;
        details?: string | null;
        resourceId?: string | null;
      })
    : undefined;
};

const now = new Date('2026-01-01T00:00:00Z');

const object = (overrides: Record<string, unknown> = {}) => ({
  id: 'obj-1',
  userId: 'owner-1',
  orgId: 'org-1',
  apiName: 'job_postings',
  label: 'Job Posting',
  labelPlural: 'Job Postings',
  primaryField: 'title',
  isActive: true,
  createdBy: 'owner-1',
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const fieldDefs = [
  { apiName: 'title', label: 'Title', fieldType: 'text', options: '[]', isRequired: true, validation: '{}' },
  { apiName: 'openings', label: 'Openings', fieldType: 'number', options: '[]', isRequired: false, validation: '{}' },
  { apiName: 'remote', label: 'Remote', fieldType: 'boolean', options: '[]', isRequired: false, validation: '{}' },
  { apiName: 'seniority', label: 'Seniority', fieldType: 'select', options: '["junior","mid","senior"]', isRequired: false, validation: '{}' },
];

const baseRecord = (overrides: Record<string, unknown> = {}) => ({
  id: 'rec-1',
  objectId: 'obj-1',
  userId: 'member-1',
  orgId: 'org-1',
  dataValues: JSON.stringify({ title: 'Backend Engineer', seniority: 'senior' }),
  createdBy: 'member-1',
  updatedBy: null,
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const ruleRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'rule-1',
  objectId: 'obj-1',
  apiName: 'notify_new_posting',
  label: 'Notify on new posting',
  triggerType: 'record_created',
  triggerConfig: '{}',
  conditionFilters: '[]',
  actions: JSON.stringify([
    { type: 'notification', config: { title: 'New posting', message: 'A posting was created' } },
  ]),
  isActive: true,
  maxRunsPerDay: 100,
  createdBy: 'owner-1',
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const baseCreateInput = (overrides: Record<string, unknown> = {}) => ({
  objectId: 'obj-1',
  userId: 'owner-1',
  orgId: 'org-1',
  actorId: 'owner-1',
  actorRole: 'owner',
  apiName: 'notify_new_posting',
  label: 'Notify on new posting',
  triggerType: 'record_created',
  ...overrides,
});

const baseEngineInput = (overrides: Record<string, unknown> = {}) => ({
  objectId: 'obj-1',
  recordId: 'rec-1',
  event: 'record_created' as const,
  actorScope: { userId: 'owner-1', orgId: 'org-1' },
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.customObject.findFirst.mockResolvedValue(object());
  mockDb.customObjectField.findMany.mockResolvedValue(fieldDefs);
  mockDb.customObjectRecord.findFirst.mockResolvedValue(baseRecord());
  mockDb.customObjectRecord.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...baseRecord(),
    ...data,
  }));
  mockDb.customObjectWorkflowRule.findFirst.mockResolvedValue(null);
  mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([]);
  mockDb.customObjectWorkflowRule.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...ruleRow(),
    ...data,
  }));
  mockDb.customObjectWorkflowRule.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...ruleRow(),
    ...data,
  }));
  mockDb.customObjectWorkflowRule.delete.mockResolvedValue(ruleRow());
  mockDb.customObjectWorkflowRun.count.mockResolvedValue(0);
  mockDb.customObjectWorkflowRun.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'run-1',
    ...data,
  }));
  mockDb.customObjectWorkflowRun.update.mockResolvedValue({});
  mockDb.customObjectWorkflowRun.findMany.mockResolvedValue([]);
  mockDb.task.create.mockResolvedValue({ id: 'task-1' });
  mockDb.outreachMessage.create.mockResolvedValue({ id: 'draft-1' });
  mockDb.webhookEndpoint.findMany.mockResolvedValue([]);
  mockDb.webhookDelivery.findFirst.mockResolvedValue({ sequence: 3 });
  mockDb.webhookDelivery.create.mockResolvedValue({});
  mockDb.auditLog.create.mockResolvedValue({});
  mockCreateNotificationOnce.mockResolvedValue({ id: 'notif-1', duplicate: false });
});

// ── Rule DDL: permission matrix ────────────────────────────────────

describe('workflow rule DDL permission matrix', () => {
  it('allows the workspace owner to create a rule', async () => {
    const res = await createRule(baseCreateInput({ actorRole: 'owner' }));
    expect(res.ok).toBe(true);
    expect(mockDb.customObjectWorkflowRule.create).toHaveBeenCalled();
  });

  it('allows a workspace admin to create a rule', async () => {
    const res = await createRule(baseCreateInput({ actorId: 'admin-1', actorRole: 'admin' }));
    expect(res.ok).toBe(true);
  });

  it('rejects a member with a 403-style honest error', async () => {
    const res = await createRule(baseCreateInput({ actorId: 'member-1', actorRole: 'member' }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('forbidden');
      expect(res.error).toContain('owners and admins');
    }
    expect(mockDb.customObjectWorkflowRule.create).not.toHaveBeenCalled();
  });

  it('rejects a viewer with a 403-style honest error', async () => {
    const res = await createRule(baseCreateInput({ actorId: 'viewer-1', actorRole: 'viewer' }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
    expect(mockDb.customObjectWorkflowRule.create).not.toHaveBeenCalled();
  });

  it('rejects another user managing personal-scope rules they do not own', async () => {
    const res = await createRule(
      baseCreateInput({ userId: 'user-1', orgId: null, actorId: 'intruder-1', actorRole: 'admin' })
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
  });

  it('resolveWorkspaceActor resolves org scope, and the resolved admin can create rules', async () => {
    mockDb.organization.findUnique.mockResolvedValue({ ownerId: 'owner-1' });
    mockDb.orgMember.findFirst.mockResolvedValue({ role: 'admin' });
    const actor = await resolveWorkspaceActor({ id: 'admin-1', orgId: 'org-1' });
    expect(actor.ok).toBe(true);
    if (!actor.ok) return;
    expect(actor.scope).toEqual({ userId: 'owner-1', orgId: 'org-1' });
    expect(actor.actorRole).toBe('admin');

    const res = await createRule(
      baseCreateInput({
        userId: actor.scope.userId,
        orgId: actor.scope.orgId,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
      })
    );
    expect(res.ok).toBe(true);
  });

  it('updateRule and deleteRule use the same owner/admin gate', async () => {
    mockDb.customObjectWorkflowRule.findFirst.mockResolvedValue(ruleRow());
    const memberUpdate = await updateRule({
      objectId: 'obj-1',
      ruleId: 'rule-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'member-1',
      actorRole: 'member',
      label: 'Nope',
    });
    expect(memberUpdate.ok).toBe(false);
    if (!memberUpdate.ok) expect(memberUpdate.code).toBe('forbidden');

    const memberDelete = await deleteRule({
      objectId: 'obj-1',
      ruleId: 'rule-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'member-1',
      actorRole: 'member',
    });
    expect(memberDelete.ok).toBe(false);
    if (!memberDelete.ok) expect(memberDelete.code).toBe('forbidden');
  });
});

// ── Rule DDL: apiName rules ────────────────────────────────────────

describe('rule apiName rules', () => {
  it('rejects an apiName that violates the regex', async () => {
    const res = await createRule(baseCreateInput({ apiName: 'Bad Name!' }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
  });

  it('rejects reserved core-model apiNames', async () => {
    for (const reserved of ['task', 'tasks', 'lead', 'deal', 'user', 'meeting']) {
      const res = await createRule(baseCreateInput({ apiName: reserved }));
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('validation');
        expect(res.error).toContain('reserved');
      }
    }
  });

  it('rejects a duplicate apiName for the same object with a conflict code', async () => {
    mockDb.customObjectWorkflowRule.findFirst.mockResolvedValue(ruleRow({ id: 'rule-other' }));
    const res = await createRule(baseCreateInput());
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('conflict');
      expect(res.error).toContain('already exists');
    }
    expect(mockDb.customObjectWorkflowRule.create).not.toHaveBeenCalled();
  });

  it('rejects an unknown object with not_found', async () => {
    mockDb.customObject.findFirst.mockResolvedValue(null);
    const res = await createRule(baseCreateInput());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });

  it('rejects rules on an archived object', async () => {
    mockDb.customObject.findFirst.mockResolvedValue(object({ isActive: false }));
    const res = await createRule(baseCreateInput());
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('archived');
    }
  });
});

// ── Rule DDL: trigger / condition / action validation ───────────────

describe('rule trigger, condition and action validation', () => {
  it('field_changed requires triggerConfig.fieldApiName to be a REAL field of the object', async () => {
    const missing = await createRule(
      baseCreateInput({ triggerType: 'field_changed', triggerConfig: {} })
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('validation');
      expect(missing.error).toContain('fieldApiName');
    }

    const unknown = await createRule(
      baseCreateInput({
        triggerType: 'field_changed',
        triggerConfig: { fieldApiName: 'ghost_field' },
      })
    );
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.code).toBe('validation');
      expect(unknown.error).toContain('ghost_field');
    }

    const valid = await createRule(
      baseCreateInput({
        apiName: 'on_title_change',
        triggerType: 'field_changed',
        triggerConfig: { fieldApiName: 'title' },
      })
    );
    expect(valid.ok).toBe(true);
  });

  it('rejects an invalid triggerType', async () => {
    const res = await createRule(baseCreateInput({ triggerType: 'on_full_moon' }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('record_created');
    }
  });

  it('rejects an unknown field in conditionFilters', async () => {
    const res = await createRule(
      baseCreateInput({
        apiName: 'senior_only',
        triggerType: 'filter_matched',
        conditionFilters: [{ field: 'ghost', op: 'eq', value: 'x' }],
      })
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('Unknown filter field "ghost"');
    }
  });

  it('rejects a disallowed op for the field type in conditionFilters', async () => {
    const res = await createRule(
      baseCreateInput({
        apiName: 'remote_rules',
        triggerType: 'filter_matched',
        conditionFilters: [{ field: 'remote', op: 'gt', value: true }],
      })
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('not allowed');
    }
  });

  it('rejects a select field filtered with a non-eq op', async () => {
    const res = await createRule(
      baseCreateInput({
        apiName: 'senior_rules',
        triggerType: 'filter_matched',
        conditionFilters: [{ field: 'seniority', op: 'ne', value: 'junior' }],
      })
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('not allowed');
    }
  });

  it('accepts a valid filter_matched rule and stores the filters as JSON', async () => {
    const res = await createRule(
      baseCreateInput({
        apiName: 'senior_only',
        triggerType: 'filter_matched',
        conditionFilters: [{ field: 'seniority', op: 'eq', value: 'senior' }],
      })
    );
    expect(res.ok).toBe(true);
    const data = mockDb.customObjectWorkflowRule.create.mock.calls[0][0].data;
    expect(JSON.parse(data.conditionFilters)).toEqual([
      { field: 'seniority', op: 'eq', value: 'senior' },
    ]);
  });

  it("rejects 'send_email' with the approval-policy wording", async () => {
    const res = await createRule(
      baseCreateInput({
        apiName: 'no_autonomous_send',
        actions: [{ type: 'send_email', config: { to: 'a@b.co', subject: 's', body: 'b' } }],
      })
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('send_email');
      expect(res.error).toContain('email_draft');
      expect(res.error).toContain('awaiting_approval');
      expect(res.error).toContain('approval policy');
    }
  });

  it("rejects 'publish_social' with the same approval-policy wording", async () => {
    const res = await createRule(
      baseCreateInput({
        apiName: 'no_social',
        actions: [{ type: 'publish_social', config: { network: 'x' } }],
      })
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('email_draft');
      expect(res.error).toContain('approval policy');
    }
  });

  it('validates every action config (missing required keys are rejected)', async () => {
    const noTitle = await createRule(
      baseCreateInput({ actions: [{ type: 'task', config: { description: 'x' } }] })
    );
    expect(noTitle.ok).toBe(false);

    const noMessage = await createRule(
      baseCreateInput({
        actions: [{ type: 'notification', config: { title: 'T' } }],
      })
    );
    expect(noMessage.ok).toBe(false);

    const noSubject = await createRule(
      baseCreateInput({ actions: [{ type: 'email_draft', config: { body: 'b' } }] })
    );
    expect(noSubject.ok).toBe(false);

    const badDueInHours = await createRule(
      baseCreateInput({
        actions: [{ type: 'task', config: { title: 'T', dueInHours: -2 } }],
      })
    );
    expect(badDueInHours.ok).toBe(false);

    const webhookNoEvent = await createRule(
      baseCreateInput({ actions: [{ type: 'webhook', config: {} }] })
    );
    expect(webhookNoEvent.ok).toBe(false);
  });

  it('rejects maxRunsPerDay outside 1–10000', async () => {
    expect((await createRule(baseCreateInput({ maxRunsPerDay: 0 }))).ok).toBe(false);
    expect((await createRule(baseCreateInput({ maxRunsPerDay: 10_001 }))).ok).toBe(false);
    expect((await createRule(baseCreateInput({ maxRunsPerDay: 2.5 }))).ok).toBe(false);
    expect((await createRule(baseCreateInput({ maxRunsPerDay: 10_000 }))).ok).toBe(true);
  });

  it('writes a rule_created audit entry', async () => {
    await createRule(baseCreateInput());
    const audit = findAudit('custom_object_workflow_rule_created');
    expect(audit).toBeDefined();
  });
});

// ── updateRule / deleteRule semantics ───────────────────────────────

describe('updateRule semantics', () => {
  beforeEach(() => {
    mockDb.customObjectWorkflowRule.findFirst.mockResolvedValue(ruleRow());
  });

  it('apiName is immutable', async () => {
    const res = await updateRule({
      objectId: 'obj-1',
      ruleId: 'rule-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'owner-1',
      actorRole: 'owner',
      apiName: 'renamed_rule',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('immutable');
    }
    expect(mockDb.customObjectWorkflowRule.update).not.toHaveBeenCalled();
  });

  it('updates the label and audits', async () => {
    const res = await updateRule({
      objectId: 'obj-1',
      ruleId: 'rule-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'owner-1',
      actorRole: 'owner',
      label: 'Renamed',
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.rule.label).toBe('Renamed');
    expect(mockDb.customObjectWorkflowRule.update).toHaveBeenCalled();
    const audit = findAudit('custom_object_workflow_rule_updated');
    expect(audit).toBeDefined();
  });

  it('re-validates a patched trigger against current fields (stale field rejected)', async () => {
    const res = await updateRule({
      objectId: 'obj-1',
      ruleId: 'rule-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'owner-1',
      actorRole: 'owner',
      triggerType: 'field_changed',
      triggerConfig: { fieldApiName: 'removed_field' },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('removed_field');
    }
    expect(mockDb.customObjectWorkflowRule.update).not.toHaveBeenCalled();
  });

  it('deactivating a rule persists isActive=false', async () => {
    const res = await updateRule({
      objectId: 'obj-1',
      ruleId: 'rule-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'owner-1',
      actorRole: 'owner',
      isActive: false,
    });
    expect(res.ok).toBe(true);
    expect(mockDb.customObjectWorkflowRule.update.mock.calls[0][0].data.isActive).toBe(false);
  });

  it('deleteRule removes the rule and audits', async () => {
    const res = await deleteRule({
      objectId: 'obj-1',
      ruleId: 'rule-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'owner-1',
      actorRole: 'owner',
    });
    expect(res.ok).toBe(true);
    expect(mockDb.customObjectWorkflowRule.delete).toHaveBeenCalledWith({ where: { id: 'rule-1' } });
    const audit = findAudit('custom_object_workflow_rule_deleted');
    expect(audit).toBeDefined();
  });

  it('unknown ruleId is not_found', async () => {
    mockDb.customObjectWorkflowRule.findFirst.mockResolvedValue(null);
    const res = await updateRule({
      objectId: 'obj-1',
      ruleId: 'rule-x',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'owner-1',
      actorRole: 'owner',
      label: 'X',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

// ── Reads: listRules / listRuns ────────────────────────────────────

describe('rule and run reads', () => {
  it('any workspace member (incl. viewer) can list rules with parsed JSON columns', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([
      ruleRow({ triggerConfig: '{"fieldApiName":"title"}', conditionFilters: '[{"field":"title","op":"eq","value":"X"}]' }),
    ]);
    const res = await listRules({ objectId: 'obj-1', userId: 'owner-1', orgId: 'org-1' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.rules).toHaveLength(1);
      expect(res.rules[0].triggerConfig).toEqual({ fieldApiName: 'title' });
      expect(res.rules[0].conditionFilters).toEqual([{ field: 'title', op: 'eq', value: 'X' }]);
      expect(res.rules[0].actions[0].type).toBe('notification');
    }
  });

  it('listRuns returns runs with parsed output and honors ruleId + pagination', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([ruleRow()]);
    mockDb.customObjectWorkflowRun.findMany.mockResolvedValue([
      {
        id: 'run-1',
        ruleId: 'rule-1',
        recordId: 'rec-1',
        status: 'succeeded',
        output: JSON.stringify([{ type: 'notification', outcome: 'succeeded' }]),
        error: null,
        triggeredByRunId: null,
        startedAt: now,
        finishedAt: now,
      },
    ]);
    mockDb.customObjectWorkflowRun.count.mockResolvedValue(1);

    const res = await listRuns({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'viewer-1',
      ruleId: 'rule-1',
      limit: '10',
      offset: '20',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.total).toBe(1);
      expect(res.limit).toBe(10);
      expect(res.offset).toBe(20);
      expect(res.runs[0].output).toEqual([{ type: 'notification', outcome: 'succeeded' }]);
    }
    const where = mockDb.customObjectWorkflowRun.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ ruleId: 'rule-1' });
  });

  it('listRuns caps the limit at 100 and rejects a ruleId from another object', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([ruleRow()]);
    await listRuns({ objectId: 'obj-1', userId: 'owner-1', orgId: 'org-1', actorId: 'm', limit: '500' });
    expect(mockDb.customObjectWorkflowRun.findMany.mock.calls[0][0].take).toBe(100);

    const res = await listRuns({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'm',
      ruleId: 'rule-from-other-object',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

// ── Engine: trigger matching ────────────────────────────────────────

describe('runRulesForRecord trigger matching', () => {
  it('record_created fires on created events', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([ruleRow()]);
    const res = await runRulesForRecord(baseEngineInput());
    expect(res.rulesEvaluated).toBe(1);
    expect(res.runs).toHaveLength(1);
    expect(res.runs[0]).toEqual({ ruleId: 'rule-1', status: 'succeeded', runId: 'run-1' });
    expect(mockDb.customObjectWorkflowRun.create).toHaveBeenCalled();
  });

  it('record_created does NOT fire on update events', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([ruleRow()]);
    const res = await runRulesForRecord(baseEngineInput({ event: 'record_updated', changedFields: ['title'] }));
    expect(res.rulesEvaluated).toBe(1);
    expect(res.runs).toHaveLength(0);
    expect(mockDb.customObjectWorkflowRun.create).not.toHaveBeenCalled();
  });

  it('field_changed fires ONLY when changedFields includes the configured field', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([
      ruleRow({ triggerType: 'field_changed', triggerConfig: '{"fieldApiName":"title"}' }),
    ]);

    const fires = await runRulesForRecord(
      baseEngineInput({ event: 'record_updated', changedFields: ['openings', 'title'] })
    );
    expect(fires.runs).toHaveLength(1);

    mockDb.customObjectWorkflowRun.create.mockClear();
    const noFire = await runRulesForRecord(
      baseEngineInput({ event: 'record_updated', changedFields: ['openings'] })
    );
    expect(noFire.runs).toHaveLength(0);
    expect(mockDb.customObjectWorkflowRun.create).not.toHaveBeenCalled();
  });

  it('field_changed does not fire on create events (no changedFields)', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([
      ruleRow({ triggerType: 'field_changed', triggerConfig: '{"fieldApiName":"title"}' }),
    ]);
    const res = await runRulesForRecord(baseEngineInput({ event: 'record_created' }));
    expect(res.runs).toHaveLength(0);
  });

  it('filter_matched fires only when the record satisfies conditionFilters', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([
      ruleRow({
        triggerType: 'filter_matched',
        conditionFilters: '[{"field":"seniority","op":"eq","value":"senior"}]',
        actions: '[]',
      }),
    ]);

    const matching = await runRulesForRecord(baseEngineInput());
    expect(matching.runs).toHaveLength(1);

    mockDb.customObjectRecord.findFirst.mockResolvedValue(
      baseRecord({ dataValues: JSON.stringify({ title: 'Backend Engineer', seniority: 'junior' }) })
    );
    mockDb.customObjectWorkflowRun.create.mockClear();
    const notMatching = await runRulesForRecord(baseEngineInput());
    expect(notMatching.runs).toHaveLength(0);
    expect(mockDb.customObjectWorkflowRun.create).not.toHaveBeenCalled();
  });

  it('inactive rules never run', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([ruleRow({ isActive: false })]);
    const res = await runRulesForRecord(baseEngineInput());
    expect(res.runs).toHaveLength(0);
  });

  it('evaluates rules against the record of the same tenant only (cross-tenant is silent-safe)', async () => {
    mockDb.customObjectRecord.findFirst.mockResolvedValue(null);
    const res = await runRulesForRecord(baseEngineInput({ recordId: 'someone-elses-record' }));
    expect(res).toEqual({ rulesEvaluated: 0, runs: [], skipped: [] });
    expect(mockDb.customObjectWorkflowRule.findMany).not.toHaveBeenCalled();
  });

  it('unknown object in scope is silent-safe', async () => {
    mockDb.customObject.findFirst.mockResolvedValue(null);
    const res = await runRulesForRecord(baseEngineInput({ objectId: 'other-object' }));
    expect(res).toEqual({ rulesEvaluated: 0, runs: [], skipped: [] });
  });
});

// ── Engine: loop guard ──────────────────────────────────────────────

describe('runRulesForRecord loop guard', () => {
  it('triggeredByRunId set → ZERO rules run, nothing is even loaded', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([ruleRow()]);
    const res = await runRulesForRecord(baseEngineInput({ triggeredByRunId: 'run-upstream' }));
    expect(res.rulesEvaluated).toBe(0);
    expect(res.runs).toEqual([]);
    expect(res.skipped).toEqual([]);
    // Nothing is loaded and nothing is written — the guard returns first.
    expect(mockDb.customObject.findFirst).not.toHaveBeenCalled();
    expect(mockDb.customObjectWorkflowRule.findMany).not.toHaveBeenCalled();
    expect(mockDb.customObjectWorkflowRun.create).not.toHaveBeenCalled();
  });
});

// ── Engine: rate cap ────────────────────────────────────────────────

describe('runRulesForRecord rate cap', () => {
  it('at cap: the rule is skipped with skipped_rate_cap, no run row is created, one audit is written', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([ruleRow({ maxRunsPerDay: 5 })]);
    mockDb.customObjectWorkflowRun.count.mockResolvedValue(5);

    const res = await runRulesForRecord(baseEngineInput());
    expect(res.runs).toHaveLength(0);
    expect(res.skipped).toEqual([{ ruleId: 'rule-1', reason: 'skipped_rate_cap' }]);
    expect(mockDb.customObjectWorkflowRun.create).not.toHaveBeenCalled();

    const countWhere = mockDb.customObjectWorkflowRun.count.mock.calls[0][0].where;
    expect(countWhere.ruleId).toBe('rule-1');
    expect(countWhere.startedAt).toBeDefined();
    expect(countWhere.startedAt.gte).toBeInstanceOf(Date);

    const audit = findAudit('custom_object_workflow_run_rate_limited');
    expect(audit).toBeDefined();
    expect(JSON.parse(audit!.details!)).toMatchObject({
      ruleId: 'rule-1',
      reason: 'skipped_rate_cap',
    });
  });

  it('under the cap: the rule runs', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([ruleRow({ maxRunsPerDay: 5 })]);
    mockDb.customObjectWorkflowRun.count.mockResolvedValue(4);
    const res = await runRulesForRecord(baseEngineInput());
    expect(res.runs).toHaveLength(1);
    expect(res.skipped).toHaveLength(0);
  });
});

// ── Engine: action execution ────────────────────────────────────────

describe('runRulesForRecord action execution', () => {
  it('executes actions IN ORDER and records the order in the run output', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([
      ruleRow({
        actions: JSON.stringify([
          { type: 'task', config: { title: 'Review posting', dueInHours: 24 } },
          { type: 'notification', config: { title: 'T', message: 'M' } },
        ]),
      }),
    ]);

    const res = await runRulesForRecord(baseEngineInput());
    expect(res.runs[0].status).toBe('succeeded');

    const updateCall = mockDb.customObjectWorkflowRun.update.mock.calls[0][0];
    expect(updateCall.where).toEqual({ id: 'run-1' });
    expect(updateCall.data.status).toBe('succeeded');
    expect(updateCall.data.finishedAt).toBeInstanceOf(Date);

    const output = JSON.parse(updateCall.data.output);
    expect(output.map((o: { type: string }) => o.type)).toEqual(['task', 'notification']);
    expect(output.every((o: { outcome: string }) => o.outcome === 'succeeded')).toBe(true);
  });

  it('task action creates a Task for the scope user with dueAt = now + dueInHours', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([
      ruleRow({
        actions: JSON.stringify([
          { type: 'task', config: { title: 'Review posting', description: 'Check it', dueInHours: 24 } },
        ]),
      }),
    ]);
    await runRulesForRecord(baseEngineInput());

    expect(mockDb.task.create).toHaveBeenCalledTimes(1);
    const taskData = mockDb.task.create.mock.calls[0][0].data;
    expect(taskData.userId).toBe('owner-1'); // scope owner, not the record creator
    expect(taskData.orgId).toBe('org-1');
    expect(taskData.leadId).toBeNull();
    expect(taskData.title).toBe('Review posting');
    expect(taskData.dueAt).toBeInstanceOf(Date);
    expect(taskData.dueAt.getTime()).toBeGreaterThan(Date.now());
    // The Task model has no description column — it is preserved in the
    // run output only (documented in the service header).
    expect(taskData.description).toBeUndefined();
    const output = JSON.parse(mockDb.customObjectWorkflowRun.update.mock.calls[0][0].data.output);
    expect(output[0].detail.descriptionPreservedInOutputOnly).toBe('Check it');
  });

  it('notification action reuses createNotificationOnce (deduped by run id)', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([ruleRow()]);
    await runRulesForRecord(baseEngineInput());

    expect(mockCreateNotificationOnce).toHaveBeenCalledTimes(1);
    const params = mockCreateNotificationOnce.mock.calls[0][0];
    expect(params.userId).toBe('owner-1');
    expect(params.title).toBe('New posting');
    expect(params.message).toBe('A posting was created');
    expect(params.dedupeKey).toContain('run-1');
    expect(params.metadata.ruleId).toBe('rule-1');
  });

  it('webhook action enqueues a NEW-07 delivery with the custom event type', async () => {
    mockDb.webhookEndpoint.findMany.mockResolvedValue([
      { id: 'endpoint-1', events: '["custom_object.record.workflow"]' },
    ]);
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([
      ruleRow({
        actions: JSON.stringify([{ type: 'webhook', config: { event: 'posting.created' } }]),
      }),
    ]);
    await runRulesForRecord(baseEngineInput());

    expect(mockDb.webhookEndpoint.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: 'owner-1', status: 'active' }),
      })
    );
    expect(mockDb.webhookDelivery.create).toHaveBeenCalledTimes(1);
    const deliveryData = mockDb.webhookDelivery.create.mock.calls[0][0].data;
    expect(deliveryData.endpointId).toBe('endpoint-1');
    expect(deliveryData.eventType).toBe('custom_object.record.workflow');
    expect(deliveryData.eventId).toBe('custom_object.record.workflow:run-1');
    expect(deliveryData.sequence).toBe(4); // max(3) + 1
    expect(deliveryData.status).toBe('pending');
    const payload = JSON.parse(deliveryData.payload);
    expect(payload.event).toBe('posting.created');
    expect(payload.ruleId).toBe('rule-1');
  });

  it('webhook action skips endpoints that do not subscribe to the workflow event type', async () => {
    mockDb.webhookEndpoint.findMany.mockResolvedValue([
      { id: 'endpoint-1', events: '["lead.created"]' },
    ]);
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([
      ruleRow({
        actions: JSON.stringify([{ type: 'webhook', config: { event: 'posting.created' } }]),
      }),
    ]);
    await runRulesForRecord(baseEngineInput());
    expect(mockDb.webhookDelivery.create).not.toHaveBeenCalled();
  });

  it('approval_request parks the run as awaiting_approval with NO autonomous effect', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([
      ruleRow({
        actions: JSON.stringify([
          { type: 'approval_request', config: { title: 'Approve outreach', message: 'Please review' } },
        ]),
      }),
    ]);
    const res = await runRulesForRecord(baseEngineInput());
    expect(res.runs[0].status).toBe('awaiting_approval');

    const updateData = mockDb.customObjectWorkflowRun.update.mock.calls[0][0].data;
    expect(updateData.status).toBe('awaiting_approval');
    const output = JSON.parse(updateData.output);
    expect(output[0]).toMatchObject({ type: 'approval_request', outcome: 'awaiting_approval' });
    // No autonomous effect of any kind.
    expect(mockDb.task.create).not.toHaveBeenCalled();
    expect(mockCreateNotificationOnce).not.toHaveBeenCalled();
    expect(mockDb.webhookDelivery.create).not.toHaveBeenCalled();
  });

  it('email_draft parks the run as awaiting_approval and NEVER sends or drafts', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([
      ruleRow({
        actions: JSON.stringify([
          { type: 'email_draft', config: { subject: 'Hello', body: 'World' } },
        ]),
      }),
    ]);
    const res = await runRulesForRecord(baseEngineInput());
    expect(res.runs[0].status).toBe('awaiting_approval');

    const updateData = mockDb.customObjectWorkflowRun.update.mock.calls[0][0].data;
    expect(updateData.status).toBe('awaiting_approval');
    const output = JSON.parse(updateData.output);
    expect(output[0]).toMatchObject({ type: 'email_draft', outcome: 'awaiting_approval' });
    expect(output[0].detail).toMatchObject({
      draft_prepared: false,
      reason: 'no autonomous send — approval gate',
      subject: 'Hello',
      body: 'World',
    });

    // NO send-call of any kind: no Gmail draft row, no outreach draft,
    // no notification, no task, no webhook.
    expect(mockDb.outreachMessage.create).not.toHaveBeenCalled();
    expect(mockCreateNotificationOnce).not.toHaveBeenCalled();
    expect(mockDb.task.create).not.toHaveBeenCalled();
    expect(mockDb.webhookDelivery.create).not.toHaveBeenCalled();
  });

  it('a succeeded action plus a parked action → run status awaiting_approval', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([
      ruleRow({
        actions: JSON.stringify([
          { type: 'task', config: { title: 'T' } },
          { type: 'email_draft', config: { subject: 's', body: 'b' } },
        ]),
      }),
    ]);
    const res = await runRulesForRecord(baseEngineInput());
    expect(res.runs[0].status).toBe('awaiting_approval');
  });

  it('a throwing action → run status failed with the error recorded', async () => {
    mockDb.task.create.mockRejectedValue(new Error('task queue down'));
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([
      ruleRow({
        actions: JSON.stringify([
          { type: 'task', config: { title: 'T' } },
          { type: 'notification', config: { title: 'T', message: 'M' } },
        ]),
      }),
    ]);

    const res = await runRulesForRecord(baseEngineInput());
    expect(res.runs[0].status).toBe('failed');

    const updateData = mockDb.customObjectWorkflowRun.update.mock.calls[0][0].data;
    expect(updateData.status).toBe('failed');
    expect(updateData.error).toContain('task queue down');
    const output = JSON.parse(updateData.output);
    expect(output[0]).toMatchObject({ type: 'task', outcome: 'failed' });
    // The failure aborts remaining actions — no further side effects.
    expect(mockCreateNotificationOnce).not.toHaveBeenCalled();
  });

  it('writes a run_completed audit entry with status + rule + record in the details', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([ruleRow()]);
    await runRulesForRecord(baseEngineInput());
    const audit = findAudit('custom_object_workflow_run_completed');
    expect(audit).toBeDefined();
    const details = JSON.parse(audit!.details!);
    expect(details.status).toBe('succeeded');
    expect(details.ruleId).toBe('rule-1');
    expect(details.recordId).toBe('rec-1');
  });
});

// ── Engine: never-throw contract ────────────────────────────────────

describe('runRulesForRecord never throws', () => {
  it('a rule-loading failure degrades to a silent-safe result', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockRejectedValue(new Error('db exploded'));
    const res = await runRulesForRecord(baseEngineInput());
    expect(res).toEqual({ rulesEvaluated: 0, runs: [], skipped: [] });
  });

  it('a run-row creation failure never propagates', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([ruleRow()]);
    mockDb.customObjectWorkflowRun.create.mockRejectedValue(new Error('insert failed'));
    await expect(runRulesForRecord(baseEngineInput())).resolves.toEqual({
      rulesEvaluated: 1,
      runs: [],
      skipped: [],
    });
  });

  it('a run-row update failure is caught into the run row (best-effort)', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([ruleRow()]);
    mockDb.customObjectWorkflowRun.update.mockRejectedValueOnce(new Error('update failed'));
    const res = await runRulesForRecord(baseEngineInput());
    // The engine does not throw; the run summary reflects what happened.
    expect(res.runs).toHaveLength(0);
  });
});

// ── record-service integration hook ─────────────────────────────────

describe('record-service workflow hook', () => {
  it('a successful createRecord triggers the engine and creates a run row', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([ruleRow()]);

    const res = await createRecord({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'member-1',
      actorRole: 'member',
      dataValues: { title: 'Backend Engineer' },
    });
    expect(res.ok).toBe(true);
    expect(mockDb.customObjectWorkflowRun.create).toHaveBeenCalledTimes(1);
    const runData = mockDb.customObjectWorkflowRun.create.mock.calls[0][0].data;
    expect(runData.ruleId).toBe('rule-1');
    expect(runData.recordId).toBe('rec-1');
    expect(runData.status).toBe('succeeded');
    expect(mockCreateNotificationOnce).toHaveBeenCalledTimes(1);
  });

  it('a failed createRecord never triggers the engine', async () => {
    mockDb.customObjectWorkflowRule.findMany.mockResolvedValue([ruleRow()]);
    const res = await createRecord({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'member-1',
      actorRole: 'member',
      dataValues: { unknown_field: 1 },
    });
    expect(res.ok).toBe(false);
    expect(mockDb.customObjectWorkflowRun.create).not.toHaveBeenCalled();
  });
});
