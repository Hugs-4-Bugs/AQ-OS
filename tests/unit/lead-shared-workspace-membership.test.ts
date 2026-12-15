import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  membership: null as null | { id: string },
  lead: null as null | Record<string, unknown>,
  update: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(async (_request: unknown, handler: (user: unknown) => Promise<unknown>) =>
    handler({ id: 'member-user', orgId: 'workspace-a' })),
}));
vi.mock('@/lib/db', () => ({
  db: {
    orgMember: { findFirst: vi.fn(async () => state.membership) },
    lead: {
      findFirst: vi.fn(async () => state.lead),
      update: state.update,
    },
    $transaction: state.transaction,
  },
}));
vi.mock('@/lib/lead-audit', () => ({ logAuditEvent: vi.fn() }));

import { GET, PUT, DELETE } from '@/app/api/leads/[id]/route';

const params = { params: Promise.resolve({ id: 'shared-lead' }) };
function req(method: string, body?: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/leads/shared-lead', {
    method,
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.membership = null;
  state.lead = {
    id: 'shared-lead',
    userId: 'lead-owner',
    orgId: 'workspace-a',
    isActive: true,
    businessName: 'Shared lead',
  };
  state.update.mockResolvedValue({ id: 'shared-lead' });
  state.transaction.mockResolvedValue(undefined);
});

describe('/api/leads/[id] — live workspace membership enforcement', () => {
  it('denies GET to a suspended member even when the JWT still contains the workspace id', async () => {
    const response = await GET(req('GET'), params);
    expect(response.status).toBe(403);
  });

  it('allows GET to an active member of the same workspace', async () => {
    state.membership = { id: 'active-membership' };
    const response = await GET(req('GET'), params);
    expect(response.status).toBe(200);
  });

  it('denies PUT to a suspended member and never updates the lead', async () => {
    const response = await PUT(req('PUT', { businessName: 'tampered' }), params);
    expect(response.status).toBe(403);
    expect(state.update).not.toHaveBeenCalled();
  });

  it('denies DELETE to a suspended member and never starts the delete transaction', async () => {
    const response = await DELETE(req('DELETE'), params);
    expect(response.status).toBe(403);
    expect(state.transaction).not.toHaveBeenCalled();
  });

  it('does not require workspace membership when the user owns the lead', async () => {
    state.lead = { ...state.lead, userId: 'member-user', orgId: null };
    const response = await GET(req('GET'), params);
    expect(response.status).toBe(200);
  });
});
