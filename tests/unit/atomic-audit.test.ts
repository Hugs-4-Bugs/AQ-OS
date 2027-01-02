// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Atomic Audit Tests (W1-C, Mandate 4.3)
//
// Verifies transactional audit integrity:
//   1. Audit-write failure  → business mutation rolled back.
//   2. Business failure     → NO success audit row is written.
//   3. Success              → mutation + audit commit together.
//   4. Audit history is append-only (no update/delete surface).
//
// Fully-mocked Prisma (follows tests/helpers/mock-db.ts conventions —
// the real DB is NEVER touched).
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mock @/lib/db with rollback-tracking $transaction ─────────────
const dbMocks = vi.hoisted(() => {
  const state = { rolledBack: false, committed: false };
  const db = {
    auditLog: {
      create: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      count: vi.fn(),
      deleteMany: vi.fn(),
    },
    apiKey: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    userAIProvider: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
    },
    subscription: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    paymentOrder: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    notification: {
      create: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
      count: vi.fn(),
    },
    sensitiveActionConfirmation: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    // Interactive-transaction proxy: resolves with the callback result,
    // or marks the transaction ROLLED BACK when the callback rejects
    // (modelling Prisma's rollback semantics for the mock).
    async $transaction(fn: (tx: unknown) => Promise<unknown>) {
      state.rolledBack = false;
      state.committed = false;
      try {
        const result = await fn(db);
        state.committed = true;
        return result;
      } catch (error) {
        state.rolledBack = true;
        throw error;
      }
    },
  };
  return { db, state };
});

vi.mock('@/lib/db', () => ({ db: dbMocks.db }));

// ─── Mock transitive dependencies of the retrofitted services ──────
vi.mock('@/lib/notification-service', () => ({
  createNotificationOnce: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/crypto/encryption', () => ({
  encryptCredential: vi.fn((v: string) => `enc:${v}`),
  decryptCredential: vi.fn((v: string) => String(v).replace(/^enc:/, '')),
  maskCredential: vi.fn(() => 'sk-***abcd'),
  canDecrypt: vi.fn(() => true),
}));
vi.mock('@/lib/ai/zai-gateway-config', () => ({
  readZaiGatewayConfigStatus: vi.fn(() => ({ resolved: false, hasToken: false })),
}));
vi.mock('@/lib/entitlement-service', () => ({
  PLAN_CREDITS: { free: 10, starter: 50, pro: 200, elite: 1000 },
}));
vi.mock('@/lib/credit-service', () => ({
  refundCredits: vi.fn().mockResolvedValue({ success: true, newBalance: 0 }),
}));

// ─── Import modules AFTER mocks are in place ───────────────────────
import {
  withAtomicAudit,
  buildAuditCreateData,
  type AtomicAuditEvent,
} from '@/lib/security/atomic-audit';
import { revokeApiKey, rotateApiKey } from '@/lib/api-key-service';
import {
  connectUserAIProvider,
  disconnectUserAIProvider,
} from '@/lib/ai/user-ai-provider-service';
import { reverseCreditsOnRefund } from '@/lib/refund-service';
import { enforceRetention } from '@/lib/compliance/retention';
import * as auditRoute from '@/app/api/audit/route';
import * as auditExportRoute from '@/app/api/audit/export/route';

const AUDIT_ROW_ID = 'audit-row-1';

beforeEach(() => {
  // Reset every model mock (history AND stale implementations leaked from
  // earlier tests), then restore the shared defaults.
  for (const model of Object.values(dbMocks.db)) {
    for (const fn of Object.values(model as Record<string, unknown>)) {
      if (vi.isMockFunction(fn)) fn.mockReset();
    }
  }
  dbMocks.db.auditLog.create.mockResolvedValue({ id: AUDIT_ROW_ID });
  dbMocks.state.rolledBack = false;
  dbMocks.state.committed = false;
});

// ─── 1-3: The atomic wrapper guarantees ────────────────────────────

describe('withAtomicAudit — transactional audit integrity', () => {
  it('SUCCESS → business mutation and audit row commit together', async () => {
    dbMocks.db.user.update.mockResolvedValue({ role: 'admin' });
    const { result, auditLogId } = await withAtomicAudit(
      (tx) =>
        (tx as unknown as typeof dbMocks.db).user.update({
          where: { id: 'user-1' },
          data: { role: 'admin' },
        }),
      () => ({
        actorId: 'admin-1',
        action: 'rbac_assign_role',
        resource: 'user',
        resourceId: 'user-1',
        outcome: 'success',
      })
    );

    expect(result).toEqual({ role: 'admin' });
    expect(auditLogId).toBe(AUDIT_ROW_ID);
    expect(dbMocks.db.user.update).toHaveBeenCalledTimes(1);
    expect(dbMocks.db.auditLog.create).toHaveBeenCalledTimes(1);
    expect(dbMocks.state.committed).toBe(true);
    expect(dbMocks.state.rolledBack).toBe(false);
  });

  it('AUDIT FAILURE → business mutation is rolled back (error propagates)', async () => {
    dbMocks.db.auditLog.create.mockRejectedValue(new Error('audit write failed'));

    await expect(
      withAtomicAudit(
        (tx) =>
          (tx as unknown as typeof dbMocks.db).user.update({
            where: { id: 'user-1' },
            data: { role: 'super_admin' },
          }),
        () => ({ actorId: 'admin-1', action: 'rbac_assign_role' })
      )
    ).rejects.toThrow('audit write failed');

    // The transaction rejected → Prisma rolls back the user.update.
    expect(dbMocks.state.rolledBack).toBe(true);
    expect(dbMocks.state.committed).toBe(false);
  });

  it('BUSINESS FAILURE → no success audit row is written', async () => {
    dbMocks.db.user.update.mockRejectedValue(new Error('user update failed'));

    await expect(
      withAtomicAudit(
        (tx) =>
          (tx as unknown as typeof dbMocks.db).user.update({
            where: { id: 'user-1' },
            data: { role: 'admin' },
          }),
        () => ({ actorId: 'admin-1', action: 'rbac_assign_role', outcome: 'success' })
      )
    ).rejects.toThrow('user update failed');

    expect(dbMocks.db.auditLog.create).not.toHaveBeenCalled();
    expect(dbMocks.state.rolledBack).toBe(true);
  });

  it('audit event can read the mutation result', async () => {
    dbMocks.db.apiKey.update.mockResolvedValue({ id: 'key-9' });
    await withAtomicAudit(
      (tx) =>
        (tx as unknown as typeof dbMocks.db).apiKey.update({
          where: { id: 'key-1' },
          data: { status: 'revoked' },
        }),
      (updated) => ({
        actorId: 'user-1',
        action: 'api_key_revoked',
        resource: 'api_key',
        resourceId: (updated as { id: string }).id,
      })
    );

    const call = dbMocks.db.auditLog.create.mock.calls[0][0] as { data: { resourceId: string } };
    expect(call.data.resourceId).toBe('key-9');
  });

  it('preserves actor/target/action/context and redacts secrets', () => {
    const data = buildAuditCreateData({
      actorId: 'actor-1',
      action: 'provider_credential_changed',
      resource: 'ai_provider_credential',
      resourceId: 'cred-1',
      details: {
        provider: 'openai',
        apiKey: 'sk_live_supersecretvalue123',
        note: 'Bearer abcdefghijklmnopqrstuvwxyz',
      },
      ipAddress: '1.2.3.4',
      userAgent: 'vitest',
      workspaceId: 'org-1',
      requestId: 'req-1',
      severity: 'HIGH',
      outcome: 'success',
      beforeState: { status: 'invalid' },
      afterState: { status: 'active' },
      confirmed: true,
      metadata: { securityEventType: 'config_change_integration' },
    });

    expect(data.userId).toBe('actor-1');
    expect(data.action).toBe('provider_credential_changed');
    expect(data.resource).toBe('ai_provider_credential');
    expect(data.resourceId).toBe('cred-1');
    expect(data.ipAddress).toBe('1.2.3.4');
    expect(data.userAgent).toBe('vitest');
    expect(data.details).not.toContain('sk_live_supersecretvalue123');
    expect(data.details).toContain('[REDACTED]');

    const meta = JSON.parse(data.metadata as string);
    expect(meta.__audit.severity).toBe('HIGH');
    expect(meta.__audit.outcome).toBe('success');
    expect(meta.__audit.workspaceId).toBe('org-1');
    expect(meta.__audit.requestId).toBe('req-1');
    expect(meta.__audit.confirmed).toBe(true);
    expect(meta.__audit.beforeState).toEqual({ status: 'invalid' });
    expect(meta.__audit.atomic).toBe(true);
    expect(meta.securityEventType).toBe('config_change_integration');
  });
});

// ─── Retrofit: API-key operations ──────────────────────────────────

describe('api-key-service — atomic audit retrofit', () => {
  it('revokeApiKey: mutation + audit commit atomically', async () => {
    dbMocks.db.apiKey.findFirst.mockResolvedValue({
      id: 'key-1',
      name: 'CI key',
      keyPrefix: 'aq_live_abc',
      environment: 'live',
      status: 'active',
      isActive: true,
    });
    dbMocks.db.apiKey.update.mockResolvedValue({ id: 'key-1', status: 'revoked' });

    await revokeApiKey('user-1', 'key-1');

    expect(dbMocks.db.apiKey.update).toHaveBeenCalledWith({
      where: { id: 'key-1' },
      data: expect.objectContaining({ status: 'revoked', isActive: false }),
    });
    const auditCall = dbMocks.db.auditLog.create.mock.calls[0][0] as {
      data: { action: string; resource: string; resourceId: string; userId: string };
    };
    expect(auditCall.data.action).toBe('api_key_revoked');
    expect(auditCall.data.resource).toBe('api_key');
    expect(auditCall.data.resourceId).toBe('key-1');
    expect(auditCall.data.userId).toBe('user-1');
    expect(dbMocks.state.committed).toBe(true);
  });

  it('revokeApiKey: audit failure rejects the revocation (rolled back)', async () => {
    dbMocks.db.apiKey.findFirst.mockResolvedValue({
      id: 'key-1',
      name: 'CI key',
      keyPrefix: 'aq_live_abc',
      environment: 'live',
      status: 'active',
      isActive: true,
    });
    dbMocks.db.auditLog.create.mockRejectedValue(new Error('audit unavailable'));

    await expect(revokeApiKey('user-1', 'key-1')).rejects.toThrow('audit unavailable');
    expect(dbMocks.state.rolledBack).toBe(true);
    expect(dbMocks.state.committed).toBe(false);
  });

  it('rotateApiKey: revoke-old + create-new + audit are ONE transaction', async () => {
    dbMocks.db.apiKey.findFirst.mockResolvedValue({
      id: 'key-1',
      userId: 'user-1',
      orgId: null,
      name: 'CI key',
      keyPrefix: 'aq_live_abc',
      environment: 'live',
      scopes: 'leads.read',
      status: 'active',
      expiresAt: null,
      rateLimitPerHour: 100,
    });
    dbMocks.db.apiKey.update.mockResolvedValue({ id: 'key-1', status: 'revoked' });
    dbMocks.db.apiKey.create.mockResolvedValue({
      id: 'key-2',
      name: 'CI key (rotated)',
      keyPrefix: 'aq_live_xyz',
      environment: 'live',
    });

    const result = await rotateApiKey('user-1', 'key-1');

    expect(result.id).toBe('key-2');
    expect(dbMocks.db.apiKey.update).toHaveBeenCalledTimes(1); // old revoked
    expect(dbMocks.db.apiKey.create).toHaveBeenCalledTimes(1); // new created
    const auditCall = dbMocks.db.auditLog.create.mock.calls[0][0] as {
      data: { action: string; resourceId: string };
    };
    expect(auditCall.data.action).toBe('api_key_rotated');
    expect(auditCall.data.resourceId).toBe('key-2');
    expect(dbMocks.state.committed).toBe(true);
  });
});

// ─── Retrofit: provider-credential changes ─────────────────────────

describe('user-ai-provider-service — atomic audit retrofit', () => {
  it('connectUserAIProvider: upsert + audit atomically; audit NEVER contains the raw key', async () => {
    dbMocks.db.userAIProvider.upsert.mockResolvedValue({
      id: 'uap-1',
      userId: 'user-1',
      provider: 'openai',
      credentialHint: 'sk-***abcd',
      modelPreferences: '{}',
      status: 'active',
      lastValidatedAt: new Date(),
      lastValidationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const row = await connectUserAIProvider({
      userId: 'user-1',
      provider: 'openai',
      apiKey: 'sk-live-raw-secret-key-value',
    });

    expect(row.id).toBe('uap-1');
    expect(dbMocks.db.userAIProvider.upsert).toHaveBeenCalledTimes(1);

    const auditCall = dbMocks.db.auditLog.create.mock.calls[0][0] as {
      data: { action: string; resource: string; details: string | null };
    };
    expect(auditCall.data.action).toBe('ai_provider_credential_connected');
    expect(auditCall.data.resource).toBe('ai_provider_credential');
    expect(auditCall.data.details).not.toContain('sk-live-raw-secret-key-value');
    expect(auditCall.data.details).toContain('openai');
    expect(dbMocks.state.committed).toBe(true);
  });

  it('connectUserAIProvider: audit failure rolls back the credential change', async () => {
    dbMocks.db.userAIProvider.upsert.mockResolvedValue({
      id: 'uap-1',
      userId: 'user-1',
      provider: 'openai',
      credentialHint: 'sk-***abcd',
      modelPreferences: '{}',
      status: 'active',
      lastValidatedAt: new Date(),
      lastValidationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    dbMocks.db.auditLog.create.mockRejectedValue(new Error('audit down'));

    await expect(
      connectUserAIProvider({
        userId: 'user-1',
        provider: 'openai',
        apiKey: 'sk-live-raw-secret-key-value',
      })
    ).rejects.toThrow('audit down');

    expect(dbMocks.state.rolledBack).toBe(true);
    expect(dbMocks.state.committed).toBe(false);
  });

  it('disconnectUserAIProvider: deletion + audit atomically', async () => {
    dbMocks.db.userAIProvider.deleteMany.mockResolvedValue({ count: 1 });

    const res = await disconnectUserAIProvider({ userId: 'user-1', provider: 'openai' });

    expect(res.disconnected).toBe(true);
    const auditCall = dbMocks.db.auditLog.create.mock.calls[0][0] as {
      data: { action: string };
    };
    expect(auditCall.data.action).toBe('ai_provider_credential_disconnected');
    expect(dbMocks.state.committed).toBe(true);
  });
});

// ─── Retrofit: billing changes (refund plan downgrade) ─────────────

describe('refund-service — atomic billing audit retrofit', () => {
  it('reverseCreditsOnRefund: downgrade + audit commit together', async () => {
    dbMocks.db.user.findUnique.mockResolvedValue({ credits: 200, plan: 'pro' });

    const res = await reverseCreditsOnRefund('user-1', 'pro', 'po-1');

    expect(res.success).toBe(true);
    expect(res.creditsReversed).toBe(200);
    expect(dbMocks.db.user.update).toHaveBeenCalledTimes(1);
    expect(dbMocks.db.subscription.updateMany).toHaveBeenCalledTimes(1);
    const auditCall = dbMocks.db.auditLog.create.mock.calls[0][0] as {
      data: { action: string; resource: string };
    };
    expect(auditCall.data.action).toBe('payment_refunded');
    expect(auditCall.data.resource).toBe('billing');
    expect(dbMocks.state.committed).toBe(true);
  });

  it('reverseCreditsOnRefund: audit failure → downgrade rolled back, reports failure', async () => {
    dbMocks.db.user.findUnique.mockResolvedValue({ credits: 200, plan: 'pro' });
    dbMocks.db.auditLog.create.mockRejectedValue(new Error('audit write failed'));

    const res = await reverseCreditsOnRefund('user-1', 'pro', 'po-1');

    // The service reports failure — the downgrade did NOT commit.
    expect(res.success).toBe(false);
    expect(dbMocks.state.rolledBack).toBe(true);
    expect(dbMocks.state.committed).toBe(false);
  });
});

// ─── 4: Audit history protection (append-only) ──────────────────────

describe('audit history protection — append-only', () => {
  it('enforceRetention NEVER deletes audit rows (archive-in-place)', async () => {
    dbMocks.db.auditLog.findMany.mockResolvedValue([{ id: 'a1' }, { id: 'a2' }]);
    // Non-audit categories still enforce (proves the loop ran the policy)
    dbMocks.db.notification.findMany.mockResolvedValue([{ id: 'n1' }]);
    dbMocks.db.notification.deleteMany.mockResolvedValue({ count: 1 });

    const result = await enforceRetention({ dryRun: false, categories: ['audit_logs', 'notifications'] });

    expect(dbMocks.db.auditLog.findMany).toHaveBeenCalledTimes(1);
    expect(dbMocks.db.auditLog.deleteMany).not.toHaveBeenCalled();
    expect(dbMocks.db.notification.deleteMany).toHaveBeenCalledTimes(1);
    expect(result.details.audit_logs.affected).toBe(2);
    expect(result.details.notifications.affected).toBe(1);
  });

  it('audit API routes expose NO mutating HTTP handlers (GET only)', () => {
    expect(Object.keys(auditRoute).sort()).toEqual(['GET']);
    expect(Object.keys(auditExportRoute).sort()).toEqual(['GET']);
  });

  it('admin security audit routes expose NO mutating HTTP handlers (source-level check)', async () => {
    // These routes cannot be imported in this suite until auth-middleware
    // exports withPermissionAndMfa (pre-existing branch gap), so assert
    // append-only at the source level — same pattern as retention.test.ts.
    const { readFile } = await import('fs/promises');
    const { resolve } = await import('path');
    const routePaths = [
      'src/app/api/admin/security/audit/route.ts',
      'src/app/api/admin/security/audit/[id]/route.ts',
      'src/app/api/admin/security/audit/verify-integrity/route.ts',
    ];
    for (const rel of routePaths) {
      const source = await readFile(resolve(process.cwd(), rel), 'utf-8');
      expect(
        /export\s+async\s+function\s+(PUT|PATCH|DELETE)\b/.test(source),
        `${rel} must not export PUT/PATCH/DELETE`
      ).toBe(false);
      expect(
        /auditLog\.(update|updateMany|delete|deleteMany)\s*\(/.test(source),
        `${rel} must not update/delete audit records`
      ).toBe(false);
    }
  });

  it('audit-chain writer module exposes no update/delete of audit records', async () => {
    const { readFile } = await import('fs/promises');
    const { resolve } = await import('path');
    const source = await readFile(
      resolve(process.cwd(), 'src/lib/security/audit-chain.ts'),
      'utf-8'
    );
    // The ONLY permitted delete is the documented chain-anchor replacement.
    const withoutAnchorReplacement = source.replace(
      /await db\.auditLog\.deleteMany\(\{\s*where:\s*\{\s*action:\s*'__chain_anchor'\s*\},?\s*\}\s*\)\.catch\(\(\)\s*=>\s*\{\}\);?/,
      ''
    );
    expect(
      /auditLog\.(update|updateMany|delete|deleteMany)\s*\(/.test(withoutAnchorReplacement),
      'audit-chain must stay append-only (only the documented anchor replacement may delete)'
    ).toBe(false);
  });
});
