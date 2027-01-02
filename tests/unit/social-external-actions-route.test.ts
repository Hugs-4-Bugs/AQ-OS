// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: POST /api/social/external-actions route
// body → service pass-through (#230 closure gap-fill)
//
// The W4-A service supports `scheduledFor` (scheduled publishing via
// the social-publisher cron) and `mediaUrl` (Instagram hosted media),
// but the HTTP route historically dropped both — making those two
// advertised capabilities unreachable through the product surface.
// These tests pin the pass-through contract at the route boundary:
//   - scheduledFor and mediaUrl are forwarded to requestExternalAction
//   - absent fields stay undefined (no behavior change for callers)
//   - non-string values are rejected with 400 before the service runs
//   - service errors still map to their documented HTTP statuses
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  user: { id: 'user-1', orgId: 'org-1', email: 'a@b.co' },
  capturedInput: null as Record<string, unknown> | null,
  serviceResult: { ok: true as const, action: { id: 'act-1', status: 'pending_approval' } },
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(
    async (
      _req: unknown,
      handler: (user: Record<string, unknown>) => Promise<unknown>
    ) => handler(state.user)
  ),
}));

vi.mock('@/lib/social/external-action-service', () => ({
  listExternalActions: vi.fn(),
  requestExternalAction: vi.fn(async (input: Record<string, unknown>) => {
    state.capturedInput = input;
    return state.serviceResult;
  }),
}));

import { POST } from '@/app/api/social/external-actions/route';

function makeRequest(body: unknown): Request {
  return new Request('http://localhost/api/social/external-actions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  state.capturedInput = null;
});

describe('POST /api/social/external-actions — plan pass-through', () => {
  it('forwards scheduledFor and mediaUrl to the service (W4-A capabilities reachable via HTTP)', async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const res = await POST(makeRequest({
      draftId: 'draft-1',
      actionType: 'publish',
      connectionId: 'conn-1',
      notes: 'launch post',
      scheduledFor: future,
      mediaUrl: 'https://cdn.example.com/pic.jpg',
    }) as unknown as Parameters<typeof POST>[0]);
    expect(res.status).toBe(201);
    expect(state.capturedInput).toMatchObject({
      user: { id: 'user-1', orgId: 'org-1' },
      draftId: 'draft-1',
      actionType: 'publish',
      connectionId: 'conn-1',
      notes: 'launch post',
      scheduledFor: future,
      mediaUrl: 'https://cdn.example.com/pic.jpg',
    });
  });

  it('keeps scheduledFor/mediaUrl undefined when absent (backward compatible)', async () => {
    const res = await POST(makeRequest({
      draftId: 'draft-1',
      actionType: 'publish',
    }) as unknown as Parameters<typeof POST>[0]);
    expect(res.status).toBe(201);
    expect(state.capturedInput).toMatchObject({ draftId: 'draft-1', actionType: 'publish' });
    expect(state.capturedInput?.scheduledFor).toBeUndefined();
    expect(state.capturedInput?.mediaUrl).toBeUndefined();
  });

  it('rejects a non-string scheduledFor with 400 before the service runs', async () => {
    const res = await POST(makeRequest({
      draftId: 'draft-1',
      actionType: 'publish',
      scheduledFor: 1700000000000,
    }) as unknown as Parameters<typeof POST>[0]);
    expect(res.status).toBe(400);
    expect(state.capturedInput).toBeNull();
  });

  it('rejects a non-string mediaUrl with 400 before the service runs', async () => {
    const res = await POST(makeRequest({
      draftId: 'draft-1',
      actionType: 'publish',
      mediaUrl: { url: 'no' },
    }) as unknown as Parameters<typeof POST>[0]);
    expect(res.status).toBe(400);
    expect(state.capturedInput).toBeNull();
  });

  it('still rejects a missing draftId with 400 before the service runs', async () => {
    const res = await POST(makeRequest({ actionType: 'publish' }) as unknown as Parameters<typeof POST>[0]);
    expect(res.status).toBe(400);
    expect(state.capturedInput).toBeNull();
  });

  it('maps service error codes to their documented HTTP statuses', async () => {
    const { requestExternalAction } = await import('@/lib/social/external-action-service');
    const mocked = vi.mocked(requestExternalAction);
    mocked.mockResolvedValueOnce({ ok: false, error: 'No connected account.', code: 'conflict' });
    const res = await POST(makeRequest({
      draftId: 'draft-1',
      actionType: 'publish',
    }) as unknown as Parameters<typeof POST>[0]);
    expect(res.status).toBe(409);
  });
});
