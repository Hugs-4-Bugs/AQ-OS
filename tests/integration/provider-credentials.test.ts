import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db as prisma } from '@/lib/db';
import {
  setWorkspaceCredential,
  deleteWorkspaceCredential,
  listWorkspaceCredentials,
  markWorkspaceCredentialValidated,
  resolveProviderCredential,
  assertProviderCallAllowed,
  upsertProviderBudget,
  listProviderBudgets,
  GOVERNED_NON_AI_PROVIDERS,
} from '@/lib/integrations/provider-credentials';

describe('workspace provider credential + budget control plane (real SQLite)', () => {
  // Uses the per-worker vitest SQLite database (vitest.setup.ts) — the
  // same database the service's own `db` client is connected to, which is
  // required because recordAuditEvent writes through the global client.
  // Org/orgMember ids are unique to this file, so no interference with
  // other suites sharing the worker database.

  afterAll(async () => {
    // Cleanup only THIS suite's rows (shared worker database).
    await prisma.workspaceProviderCredential.deleteMany({ where: { orgId: ORG } });
    await prisma.providerBudgetConfig.deleteMany({ where: { orgId: ORG } });
    await prisma.providerUsageEvent.deleteMany({ where: { orgId: ORG } });
    await prisma.auditLog.deleteMany({
      where: { resourceId: { startsWith: ORG } },
    });
    await prisma.organization.deleteMany({ where: { id: ORG } });
    await prisma.user.deleteMany({ where: { id: ACTOR } });
  });

  const ORG = 'cred-org';
  const ACTOR = 'cred-actor';

  it('saves a workspace credential encrypted with only a masked hint, then resolves it', async () => {
    await prisma.organization.create({
      data: { id: ORG, name: 'Cred Org', ownerId: ACTOR, seatLimit: 5, seatsReserved: 1 },
    });
    await prisma.user.create({
      data: { id: ACTOR, email: 'actor@example.test', passwordHash: 'x' },
    });

    const saved = await setWorkspaceCredential({
      orgId: ORG,
      actorUserId: ACTOR,
      provider: 'apollo',
      apiKey: 'sk-apollo-test-key-1234',
    });

    // The stored row must NOT contain the plaintext key.
    const row = await prisma.workspaceProviderCredential.findUniqueOrThrow({
      where: { orgId_provider: { orgId: ORG, provider: 'apollo' } },
    });
    expect(row.encryptedCredential).not.toContain('sk-apollo-test-key-1234');
    expect(row.encryptedCredential.length).toBeGreaterThan(20);
    expect(row.credentialHint).not.toContain('sk-apollo-test-key-1234');

    expect(saved.hint).not.toContain('sk-apollo-test-key-1234');
    expect(saved.status).toBe('active');

    // Resolution: workspace credential wins; value decrypts exactly.
    const resolved = await resolveProviderCredential({ provider: 'apollo', orgId: ORG });
    expect(resolved.source).toBe('workspace');
    expect(resolved.apiKey).toBe('sk-apollo-test-key-1234');

    // Audit event was written (never containing the value).
    const audit = await prisma.auditLog.findFirst({
      where: { action: 'workspace_provider_credential_saved' },
    });
    expect(audit).not.toBeNull();

    // The masked listing never exposes values.
    const listed = await listWorkspaceCredentials(ORG);
    expect(listed).toHaveLength(1);
    expect(listed[0].provider).toBe('apollo');
    expect(JSON.stringify(listed)).not.toContain('sk-apollo-test-key-1234');
  });

  it('rotates the credential via upsert (one row per org+provider) and deletes with audit', async () => {
    await setWorkspaceCredential({ orgId: ORG, actorUserId: ACTOR, provider: 'apollo', apiKey: 'sk-apollo-rotated-5678' });
    const rows = await prisma.workspaceProviderCredential.count({
      where: { orgId: ORG, provider: 'apollo' },
    });
    expect(rows).toBe(1);
    const resolved = await resolveProviderCredential({ provider: 'apollo', orgId: ORG });
    expect(resolved.apiKey).toBe('sk-apollo-rotated-5678');

    await deleteWorkspaceCredential({ orgId: ORG, actorUserId: ACTOR, provider: 'apollo' });
    const after = await prisma.workspaceProviderCredential.count({
      where: { orgId: ORG, provider: 'apollo' },
    });
    expect(after).toBe(0);
    const auditDelete = await prisma.auditLog.findFirst({
      where: { action: 'workspace_provider_credential_deleted' },
    });
    expect(auditDelete).not.toBeNull();
    // Delete is idempotent-error for a second attempt
    await expect(
      deleteWorkspaceCredential({ orgId: ORG, actorUserId: ACTOR, provider: 'apollo' }),
    ).rejects.toThrow('CREDENTIAL_NOT_FOUND');
  });

  it('rejects unsupported providers and blank credentials', async () => {
    await expect(
      setWorkspaceCredential({ orgId: ORG, actorUserId: ACTOR, provider: 'not-a-provider', apiKey: 'x' }),
    ).rejects.toThrow('UNSUPPORTED_PROVIDER');
    await expect(
      setWorkspaceCredential({ orgId: ORG, actorUserId: ACTOR, provider: 'apollo', apiKey: '   ' }),
    ).rejects.toThrow('INVALID_CREDENTIAL');
  });

  it('an INVALID workspace credential fails CLOSED (no platform env fallback)', async () => {
    await setWorkspaceCredential({ orgId: ORG, actorUserId: ACTOR, provider: 'millionverifier', apiKey: 'mv-key-1' });
    await prisma.workspaceProviderCredential.update({
      where: { orgId_provider: { orgId: ORG, provider: 'millionverifier' } },
      data: { status: 'invalid' },
    });
    const resolved = await resolveProviderCredential({ provider: 'millionverifier', orgId: ORG });
    expect(resolved.apiKey).toBeNull();
    expect(resolved.source).toBe('none');
  });

  it('enforces the monthly budget ceiling and the provider kill-switch', async () => {
    await setWorkspaceCredential({ orgId: ORG, actorUserId: ACTOR, provider: 'hunter', apiKey: 'hunter-key' });

    // Unlimited by default
    const open = await assertProviderCallAllowed({ provider: 'hunter', orgId: ORG });
    expect(open.allowed).toBe(true);

    // Record 3 usage events this month, then set a limit of 3.
    for (let i = 0; i < 3; i++) {
      await prisma.providerUsageEvent.create({
        data: { requestId: `usage-${i}`, orgId: ORG, provider: 'hunter', operation: 'domain_search', units: 1 },
      });
    }
    await upsertProviderBudget({
      orgId: ORG, actorUserId: ACTOR, provider: 'hunter', enabled: true, monthlyLimit: 3,
    });

    const blocked = await assertProviderCallAllowed({ provider: 'hunter', orgId: ORG });
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) expect(blocked.reason).toBe('PROVIDER_BUDGET_EXCEEDED');

    // A raised limit unblocks; the disable-switch blocks regardless of usage.
    await upsertProviderBudget({
      orgId: ORG, actorUserId: ACTOR, provider: 'hunter', enabled: true, monthlyLimit: 10,
    });
    const raised = await assertProviderCallAllowed({ provider: 'hunter', orgId: ORG });
    expect(raised.allowed).toBe(true);
    if (raised.allowed) expect(raised.remaining).toBe(7);

    await upsertProviderBudget({
      orgId: ORG, actorUserId: ACTOR, provider: 'hunter', enabled: false, monthlyLimit: 10,
    });
    const disabled = await assertProviderCallAllowed({ provider: 'hunter', orgId: ORG });
    expect(disabled.allowed).toBe(false);
    if (!disabled.allowed) expect(disabled.reason).toBe('PROVIDER_DISABLED');

    // Budget listing shows usage vs limit.
    const budgets = await listProviderBudgets(ORG);
    const hunter = budgets.find((b) => b.provider === 'hunter');
    expect(hunter?.usageThisMonth).toBe(3);
    expect(hunter?.monthlyLimit).toBe(10);
    expect(hunter?.enabled).toBe(false);

    // All budget rows never contain a credential value.
    expect(JSON.stringify(budgets)).not.toContain('hunter-key');
  });


  it('persists sanitized validation errors — provider echo never survives', async () => {
    await setWorkspaceCredential({
      orgId: ORG, actorUserId: ACTOR, provider: 'companies_house', apiKey: 'ch-key-2027-abcdef',
    });
    const echo = 'HTTP 401 {"detail":"Authorization: Bearer ch-key-2027-abcdef rejected"}';
    await markWorkspaceCredentialValidated({
      orgId: ORG, provider: 'companies_house', error: echo,
    });
    const row = await prisma.workspaceProviderCredential.findUniqueOrThrow({
      where: { orgId_provider: { orgId: ORG, provider: 'companies_house' } },
    });
    expect(row.status).toBe('invalid');
    expect(row.lastValidationError).not.toContain('ch-key-2027-abcdef');
    // and the masked listing stays key-free as well
    const listed = await listWorkspaceCredentials(ORG);
    expect(JSON.stringify(listed)).not.toContain('ch-key-2027-abcdef');

    await markWorkspaceCredentialValidated({ orgId: ORG, provider: 'companies_house', error: null });
    const recovered = await prisma.workspaceProviderCredential.findUniqueOrThrow({
      where: { orgId_provider: { orgId: ORG, provider: 'companies_house' } },
    });
    expect(recovered.status).toBe('active');
    expect(recovered.lastValidationError).toBeNull();
  });

  it('writes the rotation audit inside the same commit as the mutation', async () => {
    const before = await prisma.auditLog.count({
      where: { action: 'workspace_provider_credential_saved', resourceId: `${ORG}:hunter` },
    });
    await setWorkspaceCredential({
      orgId: ORG, actorUserId: ACTOR, provider: 'hunter', apiKey: 'hunter-key-v2',
    });
    const after = await prisma.auditLog.count({
      where: { action: 'workspace_provider_credential_saved', resourceId: `${ORG}:hunter` },
    });
    expect(after).toBe(before + 1);
    const saved = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'workspace_provider_credential_saved', resourceId: `${ORG}:hunter` },
      orderBy: { createdAt: 'desc' },
    });
    // Hash-chained audit row; details carry the hint, never the value.
    expect(saved.sequence).not.toBeNull();
    expect(saved.eventHash).not.toBeNull();
    expect(saved.details).not.toContain('hunter-key-v2');
  });

  it('covers exactly the governed provider catalog', () => {
    expect([...GOVERNED_NON_AI_PROVIDERS].sort()).toEqual(
      ['apollo', 'companies_house', 'hunter', 'millionverifier'],
    );
  });
});
