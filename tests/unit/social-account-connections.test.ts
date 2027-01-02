// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Social Account Connections + Governed
// External Actions (NEW-03, issue #230)
// Covers: consent + platform + scope validation, the
// one-connection-per-platform conflict, the DDL role matrix,
// markConnected's ALWAYS-refusal (SOCIAL_PUBLISHING_BLOCKER),
// revoke/expire transitions, honest health checks, REAL rate
// limiting (10/hour per connection), the approved-draft requirement
// for external actions, member request rights, owner/admin-only
// approval (approver ALWAYS from the session), the honest execution
// refusal (status 'refused', executedAt null, NO side effects),
// audit events, and list visibility. Fully mocked db.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    organization: { findUnique: vi.fn() },
    orgMember: { findFirst: vi.fn() },
    socialAccountConnection: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    socialExternalAction: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    socialDraft: {
      findFirst: vi.fn(),
      update: vi.fn(),
    },
    auditLog: { create: vi.fn() },
  },
}));

import {
  createConnection,
  markConnected,
  revokeConnection,
  expireConnection,
  listConnections,
  getConnection,
  checkConnectionHealth,
  checkConnectionRateLimit,
  RATE_LIMIT,
  SOCIAL_CONNECTION_SCOPES,
  SOCIAL_CONNECTION_SCOPE_DESCRIPTIONS,
  SOCIAL_PUBLISHING_BLOCKER,
} from '@/lib/social/social-account-service';
import {
  requestExternalAction,
  approveExternalAction,
  executeExternalAction,
  getExternalAction,
  listExternalActions,
  ACTION_AUDIT_NOTE,
  HANDOFF_PATH,
} from '@/lib/social/external-action-service';
import { db } from '@/lib/db';

const mockDb = db as any;

const now = new Date('2026-01-01T00:00:00Z');
const user = { id: 'user-1', orgId: null };

const baseConnection = (overrides: Record<string, unknown> = {}) => ({
  id: 'conn-1',
  userId: 'user-1',
  orgId: null,
  platform: 'linkedin',
  status: 'pending_authorization',
  accountHandle: null,
  grantedScopes: '[]',
  consentAt: now,
  authorizedAt: null,
  revokedAt: null,
  revocationReason: null,
  lastCheckedAt: null,
  rateLimitState: '{}',
  createdBy: 'user-1',
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const baseAction = (overrides: Record<string, unknown> = {}) => ({
  id: 'act-1',
  userId: 'user-1',
  orgId: null,
  connectionId: null,
  draftId: 'draft-1',
  actionType: 'message',
  status: 'pending_approval',
  requestedBy: 'user-1',
  approvedBy: null,
  approvedAt: null,
  executedAt: null,
  refusalReason: null,
  outcome: null,
  createdAt: now,
  ...overrides,
});

const baseDraft = (overrides: Record<string, unknown> = {}) => ({
  id: 'draft-1',
  userId: 'user-1',
  orgId: null,
  platform: 'linkedin',
  contentType: 'connection_note',
  content: 'Hello — quick connection request.',
  charCount: 33,
  status: 'approved',
  ...overrides,
});

const validEvidence = {
  provider: 'linkedin',
  grantedAt: '2026-01-01T00:00:00Z',
  scopes: ['message'],
};

let connectionState: Record<string, any>;
let actionState: Record<string, any>;
let createdActions: Record<string, any>[];

beforeEach(() => {
  vi.clearAllMocks();
  connectionState = baseConnection();
  actionState = baseAction();
  createdActions = [];
  mockDb.organization.findUnique.mockResolvedValue(null);
  mockDb.orgMember.findFirst.mockResolvedValue(null);
  mockDb.socialAccountConnection.findFirst.mockImplementation(
    async () => connectionState
  );
  mockDb.socialAccountConnection.findMany.mockResolvedValue([connectionState]);
  mockDb.socialAccountConnection.count.mockResolvedValue(1);
  mockDb.socialAccountConnection.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => ({
      ...baseConnection(),
      ...data,
    })
  );
  mockDb.socialAccountConnection.update.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => {
      connectionState = { ...connectionState, ...data };
      return connectionState;
    }
  );
  mockDb.socialExternalAction.findFirst.mockImplementation(async () => actionState);
  mockDb.socialExternalAction.findMany.mockResolvedValue([actionState]);
  mockDb.socialExternalAction.count.mockResolvedValue(1);
  mockDb.socialExternalAction.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => {
      const created = { ...baseAction(), ...data };
      createdActions.push(created);
      actionState = created;
      return created;
    }
  );
  mockDb.socialExternalAction.update.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => {
      actionState = { ...actionState, ...data };
      return actionState;
    }
  );
  mockDb.socialDraft.findFirst.mockResolvedValue(baseDraft());
  mockDb.socialDraft.update.mockResolvedValue(baseDraft());
  mockDb.auditLog.create.mockResolvedValue({});
});

describe('vocabulary (NEW-03 requirement: scopes with descriptions)', () => {
  it('exports the three capability scopes with descriptions', () => {
    expect([...SOCIAL_CONNECTION_SCOPES]).toEqual(['publish', 'message', 'follow']);
    for (const scope of SOCIAL_CONNECTION_SCOPES) {
      expect(SOCIAL_CONNECTION_SCOPE_DESCRIPTIONS[scope].length).toBeGreaterThan(0);
    }
  });

  it('exports the honest publishing blocker verbatim', () => {
    expect(SOCIAL_PUBLISHING_BLOCKER).toContain(
      'AcquisitionOS has no LinkedIn/Instagram API access'
    );
    expect(SOCIAL_PUBLISHING_BLOCKER).toContain(
      'Draft approval + manual hand-off remains the only supported workflow.'
    );
  });

  it('exports the real rate limit (10 requests per connection per hour)', () => {
    expect(RATE_LIMIT.maxRequests).toBe(10);
    expect(RATE_LIMIT.windowMs).toBe(3_600_000);
  });
});

describe('createConnection', () => {
  beforeEach(() => {
    mockDb.socialAccountConnection.findFirst.mockResolvedValue(null);
  });

  it('requires explicit consent (false → validation)', async () => {
    const res = await createConnection({
      user,
      platform: 'linkedin',
      consent: false,
      grantedScopes: ['message'],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('consent');
    }
    expect(mockDb.socialAccountConnection.create).not.toHaveBeenCalled();
  });

  it('rejects unsupported platforms', async () => {
    const res = await createConnection({ user, platform: 'twitter', consent: true });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
    expect(mockDb.socialAccountConnection.create).not.toHaveBeenCalled();
  });

  it('rejects invalid and duplicate scopes', async () => {
    let res = await createConnection({
      user,
      platform: 'linkedin',
      consent: true,
      grantedScopes: ['message', 'administer'],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');

    res = await createConnection({
      user,
      platform: 'linkedin',
      consent: true,
      grantedScopes: ['message', 'message'],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
  });

  it('creates a pending_authorization connection with consentAt and audits it', async () => {
    const res = await createConnection({
      user,
      platform: 'instagram',
      accountHandle: '@acqos',
      consent: true,
      grantedScopes: ['publish', 'follow'],
    });
    expect(res.ok).toBe(true);
    const createArgs = mockDb.socialAccountConnection.create.mock.calls[0][0].data;
    expect(createArgs.status).toBe('pending_authorization');
    expect(createArgs.platform).toBe('instagram');
    expect(createArgs.grantedScopes).toBe(JSON.stringify(['publish', 'follow']));
    expect(createArgs.consentAt).toBeInstanceOf(Date);
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'social_account_connection_created',
          resource: 'social_account_connection',
        }),
      })
    );
  });

  it('ONE connection per platform per scope (conflict)', async () => {
    mockDb.socialAccountConnection.findFirst.mockResolvedValue({ id: 'existing' });
    const res = await createConnection({ user, platform: 'linkedin', consent: true });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
    expect(mockDb.socialAccountConnection.create).not.toHaveBeenCalled();
  });
});

describe('role matrix (connection DDL: owners and admins only)', () => {
  const orgUser = (id: string) => ({ id, orgId: 'org-1' });

  function mockOrgRole(role: 'owner' | 'admin' | 'member' | 'viewer') {
    mockDb.organization.findUnique.mockResolvedValue({ ownerId: 'owner-1' });
    mockDb.orgMember.findFirst.mockResolvedValue({ role });
  }

  it('a workspace MEMBER is forbidden from creating connections', async () => {
    mockOrgRole('member');
    mockDb.socialAccountConnection.findFirst.mockResolvedValue(null);
    const res = await createConnection({ user: orgUser('member-1'), platform: 'linkedin', consent: true });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
    expect(mockDb.socialAccountConnection.create).not.toHaveBeenCalled();
    expect(mockDb.auditLog.create).not.toHaveBeenCalled();
  });

  it('a workspace ADMIN may create connections (workspace-scoped)', async () => {
    mockOrgRole('admin');
    mockDb.socialAccountConnection.findFirst.mockResolvedValue(null);
    const res = await createConnection({ user: orgUser('admin-1'), platform: 'linkedin', consent: true });
    expect(res.ok).toBe(true);
    const createArgs = mockDb.socialAccountConnection.create.mock.calls[0][0].data;
    expect(createArgs.userId).toBe('owner-1');
    expect(createArgs.orgId).toBe('org-1');
  });

  it('a workspace OWNER may create connections', async () => {
    mockOrgRole('owner');
    mockDb.socialAccountConnection.findFirst.mockResolvedValue(null);
    const res = await createConnection({ user: orgUser('owner-1'), platform: 'linkedin', consent: true });
    expect(res.ok).toBe(true);
  });
});

describe('markConnected — the honest gate', () => {
  it('ALWAYS refuses with SOCIAL_PUBLISHING_BLOCKER — even with structurally valid evidence', async () => {
    const res = await markConnected({
      user,
      connectionId: 'conn-1',
      authorizationEvidence: validEvidence,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toBe(SOCIAL_PUBLISHING_BLOCKER);
    }
    // The gate refuses: NO state change, NO fake connected status.
    expect(mockDb.socialAccountConnection.update).not.toHaveBeenCalled();
    expect(connectionState.status).toBe('pending_authorization');
  });

  it('rejects structurally invalid evidence before the refusal', async () => {
    for (const bad of [
      null,
      undefined,
      {} as any,
      { provider: '', grantedAt: '2026-01-01T00:00:00Z', scopes: [] } as any,
      { provider: 'linkedin', grantedAt: 'not-a-date', scopes: [] } as any,
      { provider: 'linkedin', grantedAt: '2026-01-01T00:00:00Z', scopes: 'nope' } as any,
    ]) {
      const res = await markConnected({
        user,
        connectionId: 'conn-1',
        authorizationEvidence: bad as any,
      });
      expect(res.ok, `evidence ${JSON.stringify(bad)}`).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('validation');
        expect(res.error).toContain('authorizationEvidence');
      }
    }
  });

  it('requires a pending_authorization connection', async () => {
    connectionState = baseConnection({ status: 'revoked' });
    const res = await markConnected({
      user,
      connectionId: 'conn-1',
      authorizationEvidence: validEvidence,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
  });

  it('not_found for a cross-tenant connection (no existence leak)', async () => {
    mockDb.socialAccountConnection.findFirst.mockResolvedValue(null);
    const res = await markConnected({
      user,
      connectionId: 'someone-elses',
      authorizationEvidence: validEvidence,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

describe('revoke / expire transitions', () => {
  it('revokes a pending connection with a reason and audits it', async () => {
    const res = await revokeConnection({ user, connectionId: 'conn-1', reason: 'wrong account' });
    expect(res.ok).toBe(true);
    expect(connectionState.status).toBe('revoked');
    expect(connectionState.revokedAt).toBeInstanceOf(Date);
    expect(connectionState.revocationReason).toBe('wrong account');
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'social_account_connection_revoked',
          resource: 'social_account_connection',
        }),
      })
    );
  });

  it('revokes a connected connection too', async () => {
    connectionState = baseConnection({ status: 'connected' });
    const res = await revokeConnection({ user, connectionId: 'conn-1' });
    expect(res.ok).toBe(true);
    expect(connectionState.status).toBe('revoked');
  });

  it('a revoked connection cannot be revoked again (conflict)', async () => {
    connectionState = baseConnection({ status: 'revoked' });
    const res = await revokeConnection({ user, connectionId: 'conn-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
  });

  it('expires a pending connection (lastCheckedAt set) and audits it', async () => {
    const res = await expireConnection({ user, connectionId: 'conn-1' });
    expect(res.ok).toBe(true);
    expect(connectionState.status).toBe('expired');
    expect(connectionState.lastCheckedAt).toBeInstanceOf(Date);
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'social_account_connection_expired',
          resource: 'social_account_connection',
        }),
      })
    );
  });

  it('an expired connection cannot expire again (conflict)', async () => {
    connectionState = baseConnection({ status: 'expired' });
    const res = await expireConnection({ user, connectionId: 'conn-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
  });
});

describe('honest health check', () => {
  it('reports apiAccessAvailable:false with the blocker — never a fake success', async () => {
    connectionState = baseConnection({ status: 'pending_authorization' });
    const res = await checkConnectionHealth({ user, connectionId: 'conn-1' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.health.apiAccessAvailable).toBe(false);
      expect(res.health.blocker).toBe(SOCIAL_PUBLISHING_BLOCKER);
      expect(res.health.statusNote).toContain('pending authorization');
      expect(res.health.checkedAt).toBeTruthy();
    }
    expect(connectionState.lastCheckedAt).toBeInstanceOf(Date);
  });
});

describe('rate limiting (REAL, not decoration)', () => {
  it('checkConnectionRateLimit: fresh window, window expiry, and the limit', () => {
    // fresh state
    let check = checkConnectionRateLimit({ rateLimitState: '{}' });
    expect(check.ok).toBe(true);
    if (check.ok) expect(check.state.count).toBe(1);

    // at the limit inside the window → rate_limited
    check = checkConnectionRateLimit({
      rateLimitState: JSON.stringify({ windowStart: Date.now(), count: RATE_LIMIT.maxRequests }),
    });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.code).toBe('rate_limited');

    // an expired window starts a fresh one
    check = checkConnectionRateLimit({
      rateLimitState: JSON.stringify({
        windowStart: Date.now() - RATE_LIMIT.windowMs - 1,
        count: RATE_LIMIT.maxRequests,
      }),
    });
    expect(check.ok).toBe(true);
    if (check.ok) expect(check.state.count).toBe(1);

    // corrupt state is treated as an empty window
    check = checkConnectionRateLimit({ rateLimitState: 'not-json' });
    expect(check.ok).toBe(true);
    if (check.ok) expect(check.state.count).toBe(1);
  });

  it('requestExternalAction enforces the limit through the connection (10/hour)', async () => {
    connectionState = baseConnection({ status: 'connected', rateLimitState: '{}' });
    for (let i = 0; i < RATE_LIMIT.maxRequests; i += 1) {
      const res = await requestExternalAction({
        user,
        draftId: 'draft-1',
        actionType: 'message',
        connectionId: 'conn-1',
      });
      expect(res.ok, `request ${i + 1}`).toBe(true);
    }
    expect(createdActions).toHaveLength(RATE_LIMIT.maxRequests);
    // The persisted state advances (REAL bookkeeping).
    const persisted = JSON.parse(connectionState.rateLimitState);
    expect(persisted.count).toBe(RATE_LIMIT.maxRequests);
    expect(typeof persisted.windowStart).toBe('number');

    const res = await requestExternalAction({
      user,
      draftId: 'draft-1',
      actionType: 'message',
      connectionId: 'conn-1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('rate_limited');
      expect(res.error).toContain('Rate limit reached');
    }
    expect(createdActions).toHaveLength(RATE_LIMIT.maxRequests); // not recorded
  });
});

describe('requestExternalAction', () => {
  it('requires an APPROVED draft (a draft in status draft → validation)', async () => {
    mockDb.socialDraft.findFirst.mockResolvedValue(baseDraft({ status: 'draft' }));
    const res = await requestExternalAction({ user, draftId: 'draft-1', actionType: 'message' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('APPROVED draft');
    }
    expect(mockDb.socialExternalAction.create).not.toHaveBeenCalled();
  });

  it('a missing/cross-tenant draft → not_found (no existence leak)', async () => {
    mockDb.socialDraft.findFirst.mockResolvedValue(null);
    const res = await requestExternalAction({ user, draftId: 'draft-1', actionType: 'message' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });

  it('rejects invalid action types', async () => {
    const res = await requestExternalAction({ user, draftId: 'draft-1', actionType: 'teleport' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
  });

  it('records pending_approval on the draft-only path (no connectionId) and audits it', async () => {
    const res = await requestExternalAction({
      user,
      draftId: 'draft-1',
      actionType: 'publish',
      notes: 'launch post',
    });
    expect(res.ok).toBe(true);
    const createArgs = mockDb.socialExternalAction.create.mock.calls[0][0].data;
    expect(createArgs.status).toBe('pending_approval');
    expect(createArgs.connectionId).toBeNull();
    expect(createArgs.draftId).toBe('draft-1');
    expect(createArgs.requestedBy).toBe('user-1');
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'social_external_action_requested',
          resource: 'social_external_action',
        }),
      })
    );
  });

  it('a workspace MEMBER may request (org scope, org-shared draft)', async () => {
    mockDb.organization.findUnique.mockResolvedValue({ ownerId: 'owner-1' });
    mockDb.orgMember.findFirst.mockResolvedValue({ role: 'member' });
    mockDb.socialDraft.findFirst.mockResolvedValue(baseDraft({ orgId: 'org-1' }));
    const res = await requestExternalAction({
      user: { id: 'member-1', orgId: 'org-1' },
      draftId: 'draft-1',
      actionType: 'message',
    });
    expect(res.ok).toBe(true);
    const createArgs = mockDb.socialExternalAction.create.mock.calls[0][0].data;
    expect(createArgs.requestedBy).toBe('member-1');
    expect(createArgs.userId).toBe('owner-1'); // workspace scope
    // the org-scope draft lookup shares drafts across the workspace
    const draftWhere = mockDb.socialDraft.findFirst.mock.calls[0][0].where;
    expect(draftWhere.orgId).toBe('org-1');
  });

  it('a connection that is not connected refuses honestly with the blocker', async () => {
    connectionState = baseConnection({ status: 'pending_authorization' });
    const res = await requestExternalAction({
      user,
      draftId: 'draft-1',
      actionType: 'message',
      connectionId: 'conn-1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toBe(SOCIAL_PUBLISHING_BLOCKER);
    }
    expect(mockDb.socialExternalAction.create).not.toHaveBeenCalled();
  });

  it('a viewer may not request (read-only role)', async () => {
    mockDb.organization.findUnique.mockResolvedValue({ ownerId: 'owner-1' });
    mockDb.orgMember.findFirst.mockResolvedValue({ role: 'viewer' });
    const res = await requestExternalAction({
      user: { id: 'viewer-1', orgId: 'org-1' },
      draftId: 'draft-1',
      actionType: 'message',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
  });
});

describe('approveExternalAction — the human approval gate', () => {
  it('a workspace MEMBER is forbidden from approving', async () => {
    mockDb.organization.findUnique.mockResolvedValue({ ownerId: 'owner-1' });
    mockDb.orgMember.findFirst.mockResolvedValue({ role: 'member' });
    actionState = baseAction();
    const res = await approveExternalAction({ user: { id: 'member-1', orgId: 'org-1' }, actionId: 'act-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
    expect(mockDb.socialExternalAction.update).not.toHaveBeenCalled();
  });

  it('approves with the approver taken from the SESSION actor (never the body) and audits it', async () => {
    mockDb.organization.findUnique.mockResolvedValue({ ownerId: 'owner-1' });
    mockDb.orgMember.findFirst.mockResolvedValue({ role: 'admin' });
    actionState = baseAction({ requestedBy: 'member-1' });
    const res = await approveExternalAction({ user: { id: 'admin-1', orgId: 'org-1' }, actionId: 'act-1' });
    expect(res.ok).toBe(true);
    expect(actionState.status).toBe('approved');
    expect(actionState.approvedBy).toBe('admin-1'); // session actor, not the requester
    expect(actionState.approvedAt).toBeInstanceOf(Date);
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'social_external_action_approved',
          resource: 'social_external_action',
        }),
      })
    );
  });

  it('only pending_approval actions can be approved (conflict)', async () => {
    actionState = baseAction({ status: 'approved' });
    const res = await approveExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
  });
});

describe('executeExternalAction — the honest refusal at the choke point', () => {
  it('refuses: status refused, refusalReason set, executedAt NULL, outcome honest — NO side effects', async () => {
    actionState = baseAction({ status: 'approved', approvedBy: 'user-1', approvedAt: now });
    mockDb.socialDraft.update.mockClear();
    mockDb.socialAccountConnection.update.mockClear();

    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);

    const updateArgs = mockDb.socialExternalAction.update.mock.calls[0][0].data;
    expect(updateArgs.status).toBe('refused');
    expect(updateArgs.refusalReason).toBe(SOCIAL_PUBLISHING_BLOCKER);
    // executedAt stays null — never a fake 'executed'.
    expect(updateArgs.executedAt).toBeUndefined();
    const outcome = JSON.parse(updateArgs.outcome);
    expect(outcome).toEqual({
      executed: false,
      apiAccessAvailable: false,
      handoffPath: HANDOFF_PATH,
    });
    expect(HANDOFF_PATH).toContain('Social Drafts tab');

    // NO side-effect mocks: nothing published, no draft mutated, no
    // connection touched by execution.
    expect(mockDb.socialDraft.update).not.toHaveBeenCalled();
    expect(mockDb.socialAccountConnection.update).not.toHaveBeenCalled();

    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'social_external_action_refused',
          resource: 'social_external_action',
        }),
      })
    );
  });

  it('only approved actions can be executed (conflict)', async () => {
    actionState = baseAction({ status: 'pending_approval' });
    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
  });

  it('ACTION_AUDIT_NOTE documents that the draft library remains the path', () => {
    expect(ACTION_AUDIT_NOTE).toContain('markSocialDraftHandedOff');
  });
});

describe('read visibility', () => {
  it('getConnection/listConnections scope by (userId, orgId)', async () => {
    const res = await getConnection({ user, connectionId: 'conn-1' });
    expect(res.ok).toBe(true);
    const where = mockDb.socialAccountConnection.findFirst.mock.calls[0][0].where;
    expect(where).toEqual({ id: 'conn-1', userId: 'user-1', orgId: null });

    const listed = await listConnections({ user, platform: 'linkedin' });
    expect(listed.ok).toBe(true);
    const listWhere = mockDb.socialAccountConnection.findMany.mock.calls[0][0].where;
    expect(listWhere).toEqual({ userId: 'user-1', orgId: null, platform: 'linkedin' });
  });

  it('a member may list connections and external actions (visibility)', async () => {
    mockDb.organization.findUnique.mockResolvedValue({ ownerId: 'owner-1' });
    mockDb.orgMember.findFirst.mockResolvedValue({ role: 'member' });
    const memberUser = { id: 'member-1', orgId: 'org-1' };
    const listed = await listConnections({ user: memberUser });
    expect(listed.ok).toBe(true);
    const actions = await listExternalActions({ user: memberUser, status: 'pending_approval' });
    expect(actions.ok).toBe(true);
    const where = mockDb.socialExternalAction.findMany.mock.calls[0][0].where;
    expect(where.userId).toBe('owner-1');
    expect(where.orgId).toBe('org-1');
    expect(where.status).toBe('pending_approval');
  });

  it('getExternalAction is tenant-scoped (cross-tenant → not_found)', async () => {
    mockDb.socialExternalAction.findFirst.mockResolvedValue(null);
    const res = await getExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});
