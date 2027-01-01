import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// ─────────────────────────────────────────────────────────────────────
// Mandate 5.2 — workspace provider credential ROUTE authorization.
//
// Verifies at the HTTP boundary:
//   · masking   — list/save responses never contain key material
//   · RBAC      — only owner/admin may rotate, delete, or test workspace
//                 credentials; a member is refused (403) before the
//                 service is invoked
//   · workspace isolation — every service call carries the caller's own
//                 orgId; org-less users get 400
// ─────────────────────────────────────────────────────────────────────

const orgMemberState = vi.hoisted(() => ({ findFirst: vi.fn() }));

vi.mock('@/lib/db', () => ({
  db: {
    orgMember: {
      findFirst: orgMemberState.findFirst,
    },
  },
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (
    _request: unknown,
    handler: (user: { id: string; orgId: string | null }) => unknown,
  ) => handler(authState.user),
}));

const authState = vi.hoisted(() => ({
  user: { id: 'user-1', orgId: 'org-1' } as { id: string; orgId: string | null },
}));

const credentialService = vi.hoisted(() => ({
  listWorkspaceCredentials: vi.fn(),
  setWorkspaceCredential: vi.fn(),
  deleteWorkspaceCredential: vi.fn(),
  listProviderBudgets: vi.fn(),
  resolveProviderCredential: vi.fn(),
  markWorkspaceCredentialValidated: vi.fn(),
  assertProviderCallAllowed: vi.fn(),
}));

vi.mock('@/lib/integrations/provider-credentials', () => ({
  GOVERNED_NON_AI_PROVIDERS: ['apollo', 'millionverifier', 'hunter', 'companies_house'],
  ...credentialService,
}));

vi.mock('@/lib/auth', () => ({
  getClientIp: vi.fn(() => '203.0.113.7'),
  getUserAgent: vi.fn(() => 'vitest-agent'),
}));

vi.mock('@/lib/lead-discovery/apollo-people', () => ({
  validateApolloApiKey: vi.fn(async () => ({ valid: true, message: 'ok' })),
}));

import { GET as listRoute, PUT as putRoute } from '@/app/api/settings/provider-credentials/route';
import { DELETE as deleteRoute } from '@/app/api/settings/provider-credentials/[provider]/route';
import { POST as testRoute } from '@/app/api/settings/provider-credentials/[provider]/test/route';

const SECRET = 'sk-workspace-secret-value-9f3a';

function makeRequest(url: string, method: string, body?: unknown) {
  return new NextRequest(`http://localhost${url}`, {
    method,
    ...(body !== undefined
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
}

function providerParams(provider = 'apollo') {
  return { params: Promise.resolve({ provider }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  authState.user = { id: 'user-1', orgId: 'org-1' };
  orgMemberState.findFirst.mockImplementation(async ({ where }: { where: { userId: string } }) => ({
    role: 'member',
    status: 'active',
    userId: where.userId,
  }));
  credentialService.listWorkspaceCredentials.mockResolvedValue([
    {
      provider: 'apollo',
      hint: 'sk-***-wksp',
      status: 'active',
      lastValidatedAt: new Date('2027-01-01T00:00:00Z'),
      lastValidationError: null,
      updatedAt: new Date('2027-01-01T00:00:00Z'),
      platformConfigured: false,
    },
  ]);
  credentialService.listProviderBudgets.mockResolvedValue([]);
  credentialService.setWorkspaceCredential.mockResolvedValue({
    provider: 'apollo',
    hint: 'sk-***-wksp',
    status: 'active',
    lastValidatedAt: null,
    lastValidationError: null,
    updatedAt: new Date('2027-01-01T00:00:00Z'),
    platformConfigured: false,
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/settings/provider-credentials (masked listing)', () => {
  it('returns masked credentials and budgets without key material', async () => {
    const res = await listRoute(makeRequest('/api/settings/provider-credentials', 'GET'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.canManage).toBe(false); // member viewer
    expect(data.credentials).toHaveLength(1);
    expect(JSON.stringify(data)).not.toContain(SECRET);
    expect(JSON.stringify(data)).not.toContain('apiKey');
    expect(credentialService.listWorkspaceCredentials).toHaveBeenCalledWith('org-1');
  });

  it('rejects users without a workspace', async () => {
    authState.user = { id: 'user-1', orgId: null };
    const res = await listRoute(makeRequest('/api/settings/provider-credentials', 'GET'));
    expect(res.status).toBe(400);
    expect(credentialService.listWorkspaceCredentials).not.toHaveBeenCalled();
  });
});

describe('PUT /api/settings/provider-credentials (rotation)', () => {
  it('refuses a workspace member (403) before touching the service', async () => {
    const res = await putRoute(
      makeRequest('/api/settings/provider-credentials', 'PUT', { provider: 'apollo', apiKey: SECRET }),
    );
    expect(res.status).toBe(403);
    expect(credentialService.setWorkspaceCredential).not.toHaveBeenCalled();
  });

  it('rotates for an admin with the caller workspace and actor attribution', async () => {
    orgMemberState.findFirst.mockResolvedValue({ role: 'admin', status: 'active' });
    const res = await putRoute(
      makeRequest('/api/settings/provider-credentials', 'PUT', { provider: 'apollo', apiKey: SECRET }),
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(credentialService.setWorkspaceCredential).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'org-1', actorUserId: 'user-1', provider: 'apollo', apiKey: SECRET }),
    );
    // Response carries only the masked hint projection.
    expect(data.credential.hint).toBe('sk-***-wksp');
    expect(JSON.stringify(data)).not.toContain(SECRET);
  });

  it('maps unsupported-provider and invalid-credential failures to 400', async () => {
    orgMemberState.findFirst.mockResolvedValue({ role: 'owner', status: 'active' });
    credentialService.setWorkspaceCredential
      .mockRejectedValueOnce(new Error('UNSUPPORTED_PROVIDER'))
      .mockRejectedValueOnce(new Error('INVALID_CREDENTIAL'));

    const first = await putRoute(
      makeRequest('/api/settings/provider-credentials', 'PUT', { provider: 'nope', apiKey: SECRET }),
    );
    expect(first.status).toBe(400);

    const second = await putRoute(
      makeRequest('/api/settings/provider-credentials', 'PUT', { provider: 'apollo', apiKey: '   ' }),
    );
    expect(second.status).toBe(400);
  });
});

describe('DELETE /api/settings/provider-credentials/[provider]', () => {
  it('refuses a workspace member (403) without deleting anything', async () => {
    const res = await deleteRoute(
      makeRequest('/api/settings/provider-credentials/apollo', 'DELETE'),
      providerParams('apollo'),
    );
    expect(res.status).toBe(403);
    expect(credentialService.deleteWorkspaceCredential).not.toHaveBeenCalled();
  });

  it('deletes for an owner with the caller workspace scope', async () => {
    orgMemberState.findFirst.mockResolvedValue({ role: 'owner', status: 'active' });
    const res = await deleteRoute(
      makeRequest('/api/settings/provider-credentials/apollo', 'DELETE'),
      providerParams('apollo'),
    );
    expect(res.status).toBe(200);
    expect(credentialService.deleteWorkspaceCredential).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'org-1', actorUserId: 'user-1', provider: 'apollo' }),
    );
  });

  it('reports 404 when no workspace credential exists for the provider', async () => {
    orgMemberState.findFirst.mockResolvedValue({ role: 'admin', status: 'active' });
    credentialService.deleteWorkspaceCredential.mockRejectedValue(new Error('CREDENTIAL_NOT_FOUND'));
    const res = await deleteRoute(
      makeRequest('/api/settings/provider-credentials/apollo', 'DELETE'),
      providerParams('apollo'),
    );
    expect(res.status).toBe(404);
  });
});

describe('POST /api/settings/provider-credentials/[provider]/test', () => {
  it('refuses a workspace member (403) before any provider call', async () => {
    const res = await testRoute(
      makeRequest('/api/settings/provider-credentials/apollo/test', 'POST'),
      providerParams('apollo'),
    );
    expect(res.status).toBe(403);
    expect(credentialService.assertProviderCallAllowed).not.toHaveBeenCalled();
    expect(credentialService.resolveProviderCredential).not.toHaveBeenCalled();
  });

  it('for an admin, resolves through the workspace control plane and reports honestly', async () => {
    orgMemberState.findFirst.mockResolvedValue({ role: 'admin', status: 'active' });
    credentialService.assertProviderCallAllowed.mockResolvedValue({ allowed: true, remaining: null });
    credentialService.resolveProviderCredential.mockResolvedValue({
      provider: 'apollo',
      apiKey: null,
      source: 'none',
    });

    const res = await testRoute(
      makeRequest('/api/settings/provider-credentials/apollo/test', 'POST'),
      providerParams('apollo'),
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.connected).toBe(false);
    expect(data.source).toBe('none');
    expect(credentialService.resolveProviderCredential).toHaveBeenCalledWith({
      provider: 'apollo',
      orgId: 'org-1',
    });
    expect(JSON.stringify(data)).not.toContain(SECRET);
  });
});
