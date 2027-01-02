// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Social Publishing Execution (W4-A)
//
// Covers the governed execution choke point with the provider fully
// mocked (no real network):
//   - draft-only (no connection) → the HONEST REFUSAL (unchanged)
//   - provider unconfigured → honest blocker refusal (EXTERNAL
//     DEPENDENCY: LinkedIn/Meta app approval)
//   - authorized path: LinkedIn publish executes (Posts API), a
//     MessageDelivery row records delivery status, the action becomes
//     'executed', the executed audit fires, executedAt is set
//   - bounded retries on transient failures (429/5xx), fail-fast on
//     non-retryable errors (401), final 'failed' with error category
//   - duplicate prevention (same draft+connection+actionType executed
//     twice → conflict, no provider call)
//   - governed capability refusals (message/follow partner programs,
//     Instagram text-only without media)
//   - scheduled publishing: plan validation, manual execution refused
//     before due time, runDueScheduledSocialActions fires due actions
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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
    integrationConnection: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    messageDelivery: { create: vi.fn() },
    auditLog: { create: vi.fn() },
  },
}));

import {
  requestExternalAction,
  approveExternalAction,
  executeExternalAction,
  runDueScheduledSocialActions,
  MAX_PUBLISH_ATTEMPTS,
  parseActionPlan,
  HANDOFF_PATH,
} from '@/lib/social/external-action-service';
import {
  INSTAGRAM_MESSAGING_BLOCKER,
  LINKEDIN_MESSAGING_BLOCKER,
  SOCIAL_FOLLOW_BLOCKER,
  INSTAGRAM_MEDIA_REQUIRED_BLOCKER,
} from '@/lib/social/publishing/publishers';
import { SOCIAL_PUBLISHING_BLOCKER } from '@/lib/social/social-account-service';
import { db } from '@/lib/db';

const mockDb = db as any;

// ── fetch mocking ──────────────────────────────────────────────────

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
  } as unknown as Response;
}

// ── fixtures ───────────────────────────────────────────────────────

const now = new Date('2026-01-01T00:00:00Z');
const user = { id: 'user-1', orgId: null };

const baseConnection = (overrides: Record<string, unknown> = {}) => ({
  id: 'conn-1',
  userId: 'user-1',
  orgId: null,
  platform: 'linkedin',
  status: 'connected',
  accountHandle: 'Test Member',
  grantedScopes: '["publish"]',
  consentAt: now,
  authorizedAt: now,
  revokedAt: null,
  revocationReason: null,
  lastCheckedAt: null,
  rateLimitState: '{}',
  createdBy: 'user-1',
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const baseDraft = (overrides: Record<string, unknown> = {}) => ({
  id: 'draft-1',
  userId: 'user-1',
  orgId: null,
  leadId: 'lead-9',
  campaignId: null,
  platform: 'linkedin',
  contentType: 'connection_note',
  content: 'Launch day is here — excited to share what we built.',
  charCount: 52,
  status: 'approved',
  revision: 1,
  revisionHistory: '[]',
  reviewedBy: 'user-1',
  reviewedAt: now,
  reviewNote: null,
  handoffNote: null,
  handoffAt: null,
  ...overrides,
});

const baseAction = (overrides: Record<string, unknown> = {}) => ({
  id: 'act-1',
  userId: 'user-1',
  orgId: null,
  connectionId: 'conn-1',
  draftId: 'draft-1',
  actionType: 'publish',
  status: 'approved',
  requestedBy: 'user-1',
  approvedBy: 'user-1',
  approvedAt: now,
  executedAt: null,
  refusalReason: null,
  outcome: null,
  createdAt: now,
  ...overrides,
});

/** The stored token bundle the token store returns when configured. */
const tokenBundle = (overrides: Record<string, unknown> = {}) => ({
  platform: 'linkedin',
  accessToken: 'li-token-1',
  refreshToken: 'li-refresh-1',
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  tokenType: 'Bearer',
  scope: 'openid profile w_member_social',
  providerSubjectId: 'li-member-77',
  providerHandle: 'Test Member',
  ...overrides,
});

let connectionState: Record<string, any>;
let actionState: Record<string, any>;
let draftState: Record<string, any>;
let createdDeliveries: Record<string, any>[];
let findFirstQueue: Array<Record<string, unknown> | null>;

beforeEach(() => {
  vi.clearAllMocks();
  connectionState = baseConnection();
  actionState = baseAction();
  draftState = baseDraft();
  createdDeliveries = [];
  findFirstQueue = [];
  mockDb.organization.findUnique.mockResolvedValue(null);
  mockDb.orgMember.findFirst.mockResolvedValue(null);

  mockDb.socialAccountConnection.findFirst.mockImplementation(async () => connectionState);
  mockDb.socialDraft.findFirst.mockImplementation(async () => draftState);
  mockDb.messageDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
    const created = { id: `delivery-${createdDeliveries.length + 1}`, ...data };
    createdDeliveries.push(created);
    return created;
  });
  mockDb.auditLog.create.mockResolvedValue({});

  mockDb.socialExternalAction.findFirst.mockImplementation(async () =>
    findFirstQueue.length > 0 ? findFirstQueue.shift() : actionState
  );
  mockDb.socialExternalAction.update.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => {
      actionState = { ...actionState, ...data };
      return actionState;
    }
  );
  mockDb.socialExternalAction.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => {
      actionState = { ...baseAction(), ...data };
      return actionState;
    }
  );
  mockDb.socialExternalAction.findMany.mockResolvedValue([]);

  // The token store module is mocked (see below) — the bundle that
  // loadProviderToken returns for this test:
  storedBundleRef.current = tokenBundle();
});

afterEach(() => {
  vi.clearAllMocks();
  delete process.env.LINKEDIN_CLIENT_ID;
  delete process.env.LINKEDIN_CLIENT_SECRET;
  delete process.env.INSTAGRAM_APP_ID;
  delete process.env.INSTAGRAM_APP_SECRET;
  vi.unstubAllGlobals();
});

// The token store is mocked at module level so the encrypted
// round-trip (covered in social-publishing-boundary.test.ts) does not
// shadow the execution-path assertions here.
const storedBundleRef: { current: Record<string, unknown> | null } = { current: null };

vi.mock('@/lib/social/publishing/token-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/social/publishing/token-store')>();
  return {
    ...actual,
    loadProviderToken: vi.fn(async () => storedBundleRef.current as any),
    storeProviderToken: vi.fn(async () => undefined),
    clearProviderToken: vi.fn(async () => undefined),
  };
});

function configureLinkedIn() {
  process.env.LINKEDIN_CLIENT_ID = 'li-client';
  process.env.LINKEDIN_CLIENT_SECRET = 'li-secret';
}

function configureInstagram() {
  process.env.INSTAGRAM_APP_ID = 'ig-app';
  process.env.INSTAGRAM_APP_SECRET = 'ig-secret';
}

// ═══ The honest refusal (unchanged pre-W4-A behavior) ═══════════════

describe('executeExternalAction — the honest refusal paths', () => {
  it('draft-only path (no connection): refused, executedAt null, honest outcome, no side effects', async () => {
    actionState = baseAction({ connectionId: null, status: 'approved' });
    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);
    const updateArgs = mockDb.socialExternalAction.update.mock.calls[0][0].data;
    expect(updateArgs.status).toBe('refused');
    expect(updateArgs.refusalReason).toBe(SOCIAL_PUBLISHING_BLOCKER);
    expect(updateArgs.executedAt).toBeUndefined();
    expect(JSON.parse(updateArgs.outcome)).toEqual({
      executed: false,
      apiAccessAvailable: false,
      handoffPath: HANDOFF_PATH,
    });
    expect(mockDb.messageDelivery.create).not.toHaveBeenCalled();
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'social_external_action_refused' }),
      })
    );
  });

  it('provider unconfigured: refused with the EXTERNAL DEPENDENCY blocker, no provider call', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    actionState = baseAction({ status: 'approved' });
    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);
    expect(actionState.status).toBe('refused');
    expect(String(actionState.refusalReason)).toContain('w_member_social');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(mockDb.messageDelivery.create).not.toHaveBeenCalled();
  });

  it('connection no longer connected: refused, honest reason', async () => {
    configureLinkedIn();
    connectionState = baseConnection({ status: 'revoked' });
    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);
    expect(actionState.status).toBe('refused');
    expect(String(actionState.refusalReason)).toContain('revoked');
  });

  it('missing stored token: failed with auth_failure — never a fake publish', async () => {
    configureLinkedIn();
    storedBundleRef.current = null;
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);
    expect(actionState.status).toBe('failed');
    const outcome = JSON.parse(actionState.outcome as string);
    expect(outcome.executed).toBe(false);
    expect(outcome.errorCategory).toBe('auth_failure');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

// ═══ The authorized provider path ═══════════════════════════════════

describe('executeExternalAction — authorized LinkedIn publish', () => {
  it('publishes via the LinkedIn Posts API, records delivery, executes + audits', async () => {
    configureLinkedIn();
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(201, {}, { 'x-restli-id': 'urn:li:share:123' })
    );
    vi.stubGlobal('fetch', fetchImpl);

    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);

    // Provider call shape (Posts API, Bearer, author URN).
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.linkedin.com/rest/posts');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer li-token-1');
    expect((init.headers as Record<string, string>)['LinkedIn-Version']).toBeTruthy();
    const body = JSON.parse(init.body as string);
    expect(body.author).toBe('urn:li:person:li-member-77');
    expect(body.commentary).toContain('Launch day');
    expect(body.visibility).toBe('PUBLIC');

    // Action outcome.
    expect(actionState.status).toBe('executed');
    expect(actionState.executedAt).toBeInstanceOf(Date);
    const outcome = JSON.parse(actionState.outcome as string);
    expect(outcome.executed).toBe(true);
    expect(outcome.providerMessageId).toBe('urn:li:share:123');
    expect(outcome.deliveryStatus).toBe('sent');
    expect(outcome.attempts).toBe(1);

    // MessageDelivery tracking row.
    expect(createdDeliveries).toHaveLength(1);
    expect(createdDeliveries[0].channel).toBe('linkedin');
    expect(createdDeliveries[0].providerMessageId).toBe('urn:li:share:123');
    expect(createdDeliveries[0].status).toBe('sent');
    expect(createdDeliveries[0].recipientId).toBe('li-member-77');

    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'social_external_action_executed' }),
      })
    );
  });

  it('retries transient 429 failures (bounded) and succeeds on attempt 2', async () => {
    configureLinkedIn();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(429, { message: 'throttled' }))
      .mockResolvedValueOnce(jsonResponse(201, {}, { 'x-restli-id': 'urn:li:share:124' }));
    vi.stubGlobal('fetch', fetchImpl);

    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(actionState.status).toBe('executed');
    const outcome = JSON.parse(actionState.outcome as string);
    expect(outcome.attempts).toBe(2);
    expect(createdDeliveries[0].retryCount).toBe(1);
  });

  it('exhausts bounded retries on persistent 5xx → failed with error record', async () => {
    configureLinkedIn();
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(503, { message: 'down' }));
    vi.stubGlobal('fetch', fetchImpl);

    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(MAX_PUBLISH_ATTEMPTS);
    expect(actionState.status).toBe('failed');
    const outcome = JSON.parse(actionState.outcome as string);
    expect(outcome.executed).toBe(false);
    expect(outcome.errorCategory).toBe('provider_error');
    expect(outcome.attempts).toBe(MAX_PUBLISH_ATTEMPTS);
    expect(createdDeliveries[0].status).toBe('failed');
    expect(createdDeliveries[0].errorCategory).toBe('provider_error');
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'social_external_action_failed' }),
      })
    );
  });

  it('fails fast on 401 (non-retryable auth failure)', async () => {
    configureLinkedIn();
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(401, { message: 'expired token' }));
    vi.stubGlobal('fetch', fetchImpl);
    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(actionState.status).toBe('failed');
    const outcome = JSON.parse(actionState.outcome as string);
    expect(outcome.errorCategory).toBe('auth_failure');
  });

  it('refreshes an expired token before publishing (LinkedIn refresh grant)', async () => {
    configureLinkedIn();
    storedBundleRef.current = tokenBundle({
      accessToken: 'li-old',
      expiresAt: new Date(Date.now() - 1000).toISOString(), // expired
      refreshToken: 'li-refresh-1',
    });
    const fetchImpl = vi
      .fn()
      // 1st call: token refresh (POST accessToken)
      .mockResolvedValueOnce(
        jsonResponse(200, { access_token: 'li-new', refresh_token: 'li-refresh-2', expires_in: 5184000 })
      )
      // 2nd call: publish
      .mockResolvedValueOnce(jsonResponse(201, {}, { 'x-restli-id': 'urn:li:share:125' }));
    vi.stubGlobal('fetch', fetchImpl);

    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);
    const [refreshUrl, refreshInit] = fetchImpl.mock.calls[0];
    expect(refreshUrl).toBe('https://www.linkedin.com/oauth/v2/accessToken');
    expect(String(refreshInit.body)).toContain('grant_type=refresh_token');
    const [publishUrl, publishInit] = fetchImpl.mock.calls[1];
    expect(publishUrl).toBe('https://api.linkedin.com/rest/posts');
    expect((publishInit.headers as Record<string, string>).Authorization).toBe('Bearer li-new');
    expect(actionState.status).toBe('executed');
  });
});

// ═══ Duplicate prevention ═══════════════════════════════════════════

describe('duplicate prevention at execution', () => {
  it('refuses a second execution of the same draft+connection+actionType (no provider call)', async () => {
    configureLinkedIn();
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    // First findFirst (action load) → the action; second (twin check)
    // → an already-executed twin with a different id.
    mockDb.socialExternalAction.findFirst.mockImplementation(async () =>
      findFirstQueue.length > 0 ? findFirstQueue.shift() : actionState
    );
    findFirstQueue.push(actionState, { id: 'act-earlier' });

    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('conflict');
      expect(res.error).toContain('Duplicate prevention');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(actionState.status).toBe('approved'); // unchanged
  });
});

// ═══ Governed capability refusals ══════════════════════════════════

describe('governed capability refusals (no public API)', () => {
  it('linkedin message → partner-program refusal recorded on the action + delivery', async () => {
    configureLinkedIn();
    actionState = baseAction({ actionType: 'message' });
    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);
    expect(actionState.status).toBe('refused');
    expect(String(actionState.refusalReason)).toBe(LINKEDIN_MESSAGING_BLOCKER);
    const outcome = JSON.parse(actionState.outcome as string);
    expect(outcome.executed).toBe(false);
    expect(outcome.apiAccessAvailable).toBe(true); // provider IS configured
    expect(createdDeliveries[0].status).toBe('provider_blocked');
  });

  it('instagram message → Messenger-platform refusal', async () => {
    configureInstagram();
    connectionState = baseConnection({ platform: 'instagram' });
    actionState = baseAction({ actionType: 'message' });
    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);
    expect(String(actionState.refusalReason)).toBe(INSTAGRAM_MESSAGING_BLOCKER);
  });

  it('follow → no public follow API refusal', async () => {
    configureLinkedIn();
    actionState = baseAction({ actionType: 'follow' });
    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);
    expect(String(actionState.refusalReason)).toBe(SOCIAL_FOLLOW_BLOCKER);
  });

  it('instagram publish without mediaUrl → platform constraint refusal', async () => {
    configureInstagram();
    connectionState = baseConnection({ platform: 'instagram' });
    actionState = baseAction({ actionType: 'publish', outcome: null });
    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);
    expect(String(actionState.refusalReason)).toBe(INSTAGRAM_MEDIA_REQUIRED_BLOCKER);
  });

  it('instagram publish WITH mediaUrl → real two-step container+publish flow', async () => {
    configureInstagram();
    connectionState = baseConnection({ platform: 'instagram' });
    storedBundleRef.current = tokenBundle({
      platform: 'instagram',
      accessToken: 'ig-token-1',
      providerSubjectId: '1789001',
      providerHandle: 'acqos',
      refreshToken: null,
    });
    actionState = baseAction({
      actionType: 'publish',
      outcome: JSON.stringify({ kind: 'plan', mediaUrl: 'https://cdn.example.com/launch.png' }),
    });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { id: 'creation-1' })) // container
      .mockResolvedValueOnce(jsonResponse(200, { id: 'ig-media-9' })); // publish
    vi.stubGlobal('fetch', fetchImpl);

    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(true);
    const [containerUrl, containerInit] = fetchImpl.mock.calls[0];
    expect(containerUrl).toBe('https://graph.facebook.com/v21.0/1789001/media');
    expect(JSON.parse(containerInit.body as string).image_url).toBe(
      'https://cdn.example.com/launch.png'
    );
    const [publishUrl, publishInit] = fetchImpl.mock.calls[1];
    expect(publishUrl).toBe('https://graph.facebook.com/v21.0/1789001/media_publish');
    expect(JSON.parse(publishInit.body as string).creation_id).toBe('creation-1');
    expect(actionState.status).toBe('executed');
    const outcome = JSON.parse(actionState.outcome as string);
    expect(outcome.providerMessageId).toBe('ig-media-9');
    expect(createdDeliveries[0].channel).toBe('instagram');
  });
});

// ═══ Scheduled publishing ═══════════════════════════════════════════

describe('scheduled publishing', () => {
  it('requestExternalAction validates scheduledFor (future ISO) and mediaUrl', async () => {
    const past = await requestExternalAction({
      user,
      draftId: 'draft-1',
      actionType: 'publish',
      scheduledFor: '2020-01-01T00:00:00Z',
    });
    expect(past.ok).toBe(false);
    if (!past.ok) expect(past.code).toBe('validation');

    const badUrl = await requestExternalAction({
      user,
      draftId: 'draft-1',
      actionType: 'publish',
      mediaUrl: 'not-a-url',
    });
    expect(badUrl.ok).toBe(false);

    const ok = await requestExternalAction({
      user,
      draftId: 'draft-1',
      actionType: 'publish',
      scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
      mediaUrl: 'https://cdn.example.com/img.png',
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      const plan = parseActionPlan(actionState.outcome as string);
      expect(plan?.kind).toBe('plan');
      expect(plan?.scheduledFor).toBeTruthy();
      expect(plan?.mediaUrl).toBe('https://cdn.example.com/img.png');
    }
  });

  it('manual execution before the scheduled time is refused (the schedule is the approval)', async () => {
    configureLinkedIn();
    actionState = baseAction({
      outcome: JSON.stringify({
        kind: 'plan',
        scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    });
    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('conflict');
      expect(res.error).toContain('scheduled');
    }
    expect(actionState.status).toBe('approved'); // unchanged
  });

  it('runDueScheduledSocialActions fires due approved actions and skips future ones', async () => {
    configureLinkedIn();
    const dueAction = baseAction({
      id: 'act-due',
      outcome: JSON.stringify({
        kind: 'plan',
        scheduledFor: new Date(Date.now() - 1000).toISOString(),
      }),
    });
    const futureAction = baseAction({
      id: 'act-future',
      outcome: JSON.stringify({
        kind: 'plan',
        scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    });
    mockDb.socialExternalAction.findMany.mockResolvedValue([futureAction, dueAction]);
    // Action loads inside executeExternalAction:
    mockDb.socialExternalAction.findFirst.mockImplementation(async () => actionState);
    actionState = dueAction;

    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(201, {}, { 'x-restli-id': 'urn:li:share:200' })
    );
    vi.stubGlobal('fetch', fetchImpl);

    const result = await runDueScheduledSocialActions({ limit: 10 });
    expect(result.processed).toBe(1);
    expect(result.results[0]).toEqual({ actionId: 'act-due', status: 'executed' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

// ═══ Approval gate unchanged ════════════════════════════════════════

describe('approval gate (regression)', () => {
  it('only pending_approval actions can be approved', async () => {
    actionState = baseAction({ status: 'approved' });
    const res = await approveExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
  });

  it('only approved actions can be executed', async () => {
    actionState = baseAction({ status: 'pending_approval' });
    const res = await executeExternalAction({ user, actionId: 'act-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
  });
});
