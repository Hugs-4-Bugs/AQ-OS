// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Integration Connection Service (NEW-08)
// Covers: create (encrypted credentials, validation), test → testing
// transition + honest test results, activation ONLY after a passing
// test (the human-approval boundary), pause/resume rules, disconnect
// clearing credentials (revocation), update rules (config change
// resets to draft), list/get never exposing decrypted credentials,
// and audit entries for lifecycle transitions.
// ═══════════════════════════════════════════════════════════════════

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  connectionFindFirst: vi.fn(),
  connectionFindMany: vi.fn(),
  connectionCreate: vi.fn(),
  connectionUpdate: vi.fn(),
  connectionDelete: vi.fn(),
  auditCreate: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    integrationConnection: {
      findFirst: state.connectionFindFirst,
      findMany: state.connectionFindMany,
      create: state.connectionCreate,
      update: state.connectionUpdate,
      delete: state.connectionDelete,
    },
    auditLog: { create: state.auditCreate },
  },
}));

import {
  createConnection,
  testConnection,
  activateConnection,
  pauseConnection,
  resumeConnection,
  disconnectConnection,
  updateConnection,
  getConnection,
  listConnections,
  deleteConnection,
} from '@/lib/integrations/connection-service';
import { decryptCredential, encryptCredential } from '@/lib/crypto/encryption';
import type { Transport } from '@/lib/integrations/connector-registry';

const okTransport: Transport = {
  fetch: async () => ({ status: 200, bodyText: '[]' }),
};

function connectionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'conn-1',
    userId: 'user-1',
    orgId: null,
    connectorId: 'generic_rest',
    name: 'My CRM',
    status: 'draft',
    credentialsEncrypted: null,
    config: JSON.stringify({ baseUrl: 'https://api.example.com', listPath: '/contacts' }),
    fieldMappings: JSON.stringify([{ source: 'name', target: 'businessName', transform: 'identity' }]),
    conflictPolicy: 'manual',
    syncDirection: 'pull',
    lastCursor: null,
    lastHealth: '{}',
    createdBy: 'user-1',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.connectionFindFirst.mockResolvedValue(connectionRow());
  state.connectionFindMany.mockResolvedValue([connectionRow()]);
  state.connectionCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...connectionRow(),
    ...data,
  }));
  state.connectionUpdate.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => ({ ...connectionRow(), ...data })
  );
  state.connectionDelete.mockResolvedValue(connectionRow());
  state.auditCreate.mockResolvedValue({ id: 'audit-1' });
});

// ── Create ─────────────────────────────────────────────────────────

describe('createConnection', () => {
  it('encrypts credentials before persisting (stored value differs from plaintext)', async () => {
    await createConnection({
      userId: 'user-1',
      connectorId: 'generic_rest',
      name: 'My CRM',
      config: { baseUrl: 'https://api.example.com', listPath: '/contacts' },
      credentials: { apiKey: 'super-secret-key-123' },
    });
    const stored = state.connectionCreate.mock.calls[0][0].data.credentialsEncrypted as string;
    expect(stored).toBeTruthy();
    expect(stored).not.toContain('super-secret-key-123');
    expect(stored.startsWith('v1:')).toBe(true);
    // The round trip restores the exact credential object.
    expect(JSON.parse(decryptCredential(stored))).toEqual({ apiKey: 'super-secret-key-123' });
  });

  it('stores no credentials column when none are provided', async () => {
    await createConnection({
      userId: 'user-1',
      connectorId: 'csv_source',
      name: 'CSV',
      config: { csvContent: 'id\n1', idColumn: 'id' },
    });
    expect(state.connectionCreate.mock.calls[0][0].data.credentialsEncrypted).toBeNull();
  });

  it('creates the connection in draft status with defaults', async () => {
    const view = await createConnection({
      userId: 'user-1',
      connectorId: 'generic_rest',
      name: 'My CRM',
      config: { baseUrl: 'https://api.example.com', listPath: '/contacts' },
    });
    const data = state.connectionCreate.mock.calls[0][0].data;
    expect(data.status).toBe('draft');
    expect(data.conflictPolicy).toBe('manual');
    expect(data.syncDirection).toBe('pull');
    expect(view.status).toBe('draft');
  });

  it('rejects an unknown connector with the registry honest error', async () => {
    await expect(
      createConnection({
        userId: 'user-1',
        connectorId: 'nope',
        name: 'X',
        config: {},
      })
    ).rejects.toThrowError(/Unknown connector "nope"/);
  });

  it('rejects a non-https baseUrl for generic_rest', async () => {
    await expect(
      createConnection({
        userId: 'user-1',
        connectorId: 'generic_rest',
        name: 'X',
        config: { baseUrl: 'http://api.example.com', listPath: '/contacts' },
      })
    ).rejects.toThrowError(/https/);
  });

  it('rejects csv_source without csvContent or idColumn', async () => {
    await expect(
      createConnection({ userId: 'user-1', connectorId: 'csv_source', name: 'X', config: { idColumn: 'id' } })
    ).rejects.toThrowError(/csvContent/);
    await expect(
      createConnection({ userId: 'user-1', connectorId: 'csv_source', name: 'X', config: { csvContent: 'id\n1' } })
    ).rejects.toThrowError(/idColumn/);
  });

  it('rejects invalid field mappings (non-whitelisted target / bad transform / dup target)', async () => {
    await expect(
      createConnection({
        userId: 'user-1',
        connectorId: 'generic_rest',
        name: 'X',
        config: { baseUrl: 'https://a.example.com', listPath: '/x' },
        fieldMappings: [{ source: 's', target: 'stage', transform: 'identity' }],
      })
    ).rejects.toThrowError(/not an allowed Lead field/);
    await expect(
      createConnection({
        userId: 'user-1',
        connectorId: 'generic_rest',
        name: 'X',
        config: { baseUrl: 'https://a.example.com', listPath: '/x' },
        fieldMappings: [{ source: 's', target: 'email', transform: 'evil' as never }],
      })
    ).rejects.toThrowError(/Invalid field mappings/);
    await expect(
      createConnection({
        userId: 'user-1',
        connectorId: 'generic_rest',
        name: 'X',
        config: { baseUrl: 'https://a.example.com', listPath: '/x' },
        fieldMappings: [
          { source: 'a', target: 'email', transform: 'identity' },
          { source: 'b', target: 'email', transform: 'identity' },
        ],
      })
    ).rejects.toThrowError(/duplicate target/);
  });

  it('rejects invalid conflict policies and sync directions', async () => {
    const base = {
      userId: 'user-1',
      connectorId: 'generic_rest',
      name: 'X',
      config: { baseUrl: 'https://a.example.com', listPath: '/x' },
    };
    await expect(createConnection({ ...base, conflictPolicy: 'chaos' as never })).rejects.toThrowError(/conflictPolicy/);
    await expect(createConnection({ ...base, syncDirection: 'sideways' as never })).rejects.toThrowError(/syncDirection/);
  });

  it('writes an audit entry on creation', async () => {
    await createConnection({
      userId: 'user-1',
      connectorId: 'generic_rest',
      name: 'My CRM',
      config: { baseUrl: 'https://api.example.com', listPath: '/contacts' },
    });
    const audit = state.auditCreate.mock.calls[0][0].data;
    expect(audit.action).toBe('integration_connection_created');
    expect(audit.userId).toBe('user-1');
  });
});

// ── Test ───────────────────────────────────────────────────────────

describe('testConnection', () => {
  it('moves draft → testing on the first test and records honest lastHealth', async () => {
    const result = await testConnection({ connectionId: 'conn-1', userId: 'user-1', transport: okTransport });
    expect(result.ok).toBe(true);
    expect(result.status).toBe('testing');
    const updateData = state.connectionUpdate.mock.calls[0][0].data;
    expect(updateData.status).toBe('testing');
    const health = JSON.parse(updateData.lastHealth);
    expect(health.ok).toBe(true);
    expect(health.detail).toContain('succeeded');
  });

  it('never claims success when the transport errors', async () => {
    const failing: Transport = {
      fetch: async () => {
        throw new Error('socket hang up');
      },
    };
    const result = await testConnection({ connectionId: 'conn-1', userId: 'user-1', transport: failing });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('socket hang up');
    const health = JSON.parse(state.connectionUpdate.mock.calls[0][0].data.lastHealth);
    expect(health.ok).toBe(false);
  });

  it('never claims success on a non-2xx response', async () => {
    const unauthorized: Transport = {
      fetch: async () => ({ status: 401, bodyText: '{"error":"bad key"}' }),
    };
    const result = await testConnection({ connectionId: 'conn-1', userId: 'user-1', transport: unauthorized });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('401');
  });

  it('decrypts stored credentials for the adapter and reports undecryptable stores honestly', async () => {
    state.connectionFindFirst.mockResolvedValue(
      connectionRow({ credentialsEncrypted: 'v1:garbage:garbage:garbage' })
    );
    const result = await testConnection({ connectionId: 'conn-1', userId: 'user-1', transport: okTransport });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('decrypted');
  });

  it('refuses to test a disconnected connection', async () => {
    state.connectionFindFirst.mockResolvedValue(connectionRow({ status: 'disconnected' }));
    await expect(
      testConnection({ connectionId: 'conn-1', userId: 'user-1', transport: okTransport })
    ).rejects.toThrowError(/disconnected/);
  });

  it('writes an audit entry for the test result', async () => {
    await testConnection({ connectionId: 'conn-1', userId: 'user-1', transport: okTransport });
    expect(state.auditCreate.mock.calls[0][0].data.action).toBe('integration_connection_tested');
  });

  it('throws an honest error when the connection is not found for the user', async () => {
    state.connectionFindFirst.mockResolvedValue(null);
    await expect(
      testConnection({ connectionId: 'conn-1', userId: 'user-2', transport: okTransport })
    ).rejects.toThrowError(/not accessible/);
  });
});

// ── Activation — the human-approval boundary ───────────────────────

describe('activateConnection', () => {
  it('activates from testing only after a passing test', async () => {
    state.connectionFindFirst.mockResolvedValue(
      connectionRow({
        status: 'testing',
        lastHealth: JSON.stringify({ ok: true, checkedAt: '2026-01-02T00:00:00Z', detail: 'Connection test succeeded' }),
      })
    );
    const view = await activateConnection({ connectionId: 'conn-1', userId: 'user-1' });
    expect(view.status).toBe('active');
    expect(state.connectionUpdate.mock.calls[0][0].data.status).toBe('active');
    expect(state.auditCreate.mock.calls[0][0].data.action).toBe('integration_connection_activated');
  });

  it('rejects activation from draft (test first)', async () => {
    const view = await activateConnection({ connectionId: 'conn-1', userId: 'user-1' }).catch((e: Error) => e.message);
    expect(view).toContain('testing');
  });

  it('rejects activation after a FAILED test with an honest message', async () => {
    state.connectionFindFirst.mockResolvedValue(
      connectionRow({
        status: 'testing',
        lastHealth: JSON.stringify({ ok: false, checkedAt: '2026-01-02T00:00:00Z', detail: 'HTTP 401: bad key' }),
      })
    );
    await expect(activateConnection({ connectionId: 'conn-1', userId: 'user-1' })).rejects.toThrowError(
      /passing connection test/
    );
    expect(state.connectionUpdate).not.toHaveBeenCalled();
  });

  it('rejects activation when never tested (no lastHealth)', async () => {
    state.connectionFindFirst.mockResolvedValue(connectionRow({ status: 'testing', lastHealth: '{}' }));
    await expect(activateConnection({ connectionId: 'conn-1', userId: 'user-1' })).rejects.toThrowError(
      /never tested/
    );
  });

  it('rejects activation from active or paused states', async () => {
    state.connectionFindFirst.mockResolvedValue(connectionRow({ status: 'active' }));
    await expect(activateConnection({ connectionId: 'conn-1', userId: 'user-1' })).rejects.toThrowError(/testing/);
    state.connectionFindFirst.mockResolvedValue(connectionRow({ status: 'paused' }));
    await expect(activateConnection({ connectionId: 'conn-1', userId: 'user-1' })).rejects.toThrowError(/testing/);
  });
});

// ── Pause / resume ─────────────────────────────────────────────────

describe('pauseConnection / resumeConnection', () => {
  it('pauses an active connection and audits it', async () => {
    state.connectionFindFirst.mockResolvedValue(connectionRow({ status: 'active' }));
    const view = await pauseConnection({ connectionId: 'conn-1', userId: 'user-1' });
    expect(view.status).toBe('paused');
    expect(state.auditCreate.mock.calls[0][0].data.action).toBe('integration_connection_paused');
  });

  it('refuses to pause a non-active connection', async () => {
    await expect(pauseConnection({ connectionId: 'conn-1', userId: 'user-1' })).rejects.toThrowError(/active/);
  });

  it('resumes a paused connection only when the last test passed', async () => {
    state.connectionFindFirst.mockResolvedValue(
      connectionRow({
        status: 'paused',
        lastHealth: JSON.stringify({ ok: true, checkedAt: '2026-01-02T00:00:00Z', detail: 'fine' }),
      })
    );
    const view = await resumeConnection({ connectionId: 'conn-1', userId: 'user-1' });
    expect(view.status).toBe('active');
    expect(state.auditCreate.mock.calls[0][0].data.action).toBe('integration_connection_resumed');
  });

  it('refuses to resume when the last test failed', async () => {
    state.connectionFindFirst.mockResolvedValue(
      connectionRow({
        status: 'paused',
        lastHealth: JSON.stringify({ ok: false, checkedAt: '2026-01-02T00:00:00Z', detail: 'HTTP 500' }),
      })
    );
    await expect(resumeConnection({ connectionId: 'conn-1', userId: 'user-1' })).rejects.toThrowError(
      /last connection test to have passed/
    );
  });
});

// ── Disconnect (revocation) ─────────────────────────────────────────

describe('disconnectConnection', () => {
  it('clears stored credentials (real revocation) and audits', async () => {
    const view = await disconnectConnection({ connectionId: 'conn-1', userId: 'user-1' });
    expect(view.status).toBe('disconnected');
    expect(view.hasCredentials).toBe(false);
    const data = state.connectionUpdate.mock.calls[0][0].data;
    expect(data.status).toBe('disconnected');
    expect(data.credentialsEncrypted).toBeNull();
    expect(state.auditCreate.mock.calls[0][0].data.action).toBe('integration_connection_disconnected');
  });

  it('is idempotent for already-disconnected connections', async () => {
    state.connectionFindFirst.mockResolvedValue(connectionRow({ status: 'disconnected', credentialsEncrypted: null }));
    const view = await disconnectConnection({ connectionId: 'conn-1', userId: 'user-1' });
    expect(view.status).toBe('disconnected');
    expect(state.connectionUpdate).not.toHaveBeenCalled();
  });
});

// ── Update ─────────────────────────────────────────────────────────

describe('updateConnection', () => {
  it('updates name, mappings, policy and direction without a status reset', async () => {
    state.connectionFindFirst.mockResolvedValue(connectionRow({ status: 'active' }));
    const view = await updateConnection({
      connectionId: 'conn-1',
      userId: 'user-1',
      name: 'Renamed CRM',
      fieldMappings: [{ source: 'name', target: 'businessName', transform: 'trim' }],
      conflictPolicy: 'source_wins',
      syncDirection: 'bidirectional',
    });
    expect(view.name).toBe('Renamed CRM');
    const data = state.connectionUpdate.mock.calls[0][0].data;
    expect(data.status).toBeUndefined(); // no reset
    expect(data.conflictPolicy).toBe('source_wins');
  });

  it('resets status to draft when the config changes (re-test + re-activation required)', async () => {
    state.connectionFindFirst.mockResolvedValue(
      connectionRow({ status: 'active', lastHealth: JSON.stringify({ ok: true, detail: 'fine' }) })
    );
    const view = await updateConnection({
      connectionId: 'conn-1',
      userId: 'user-1',
      config: { baseUrl: 'https://other.example.com', listPath: '/contacts' },
    });
    expect(view.status).toBe('draft');
    const health = JSON.parse(state.connectionUpdate.mock.calls[0][0].data.lastHealth);
    expect(health.ok).toBe(false);
    expect(health.detail).toContain('changed');
  });

  it('keeps status when the config is written unchanged', async () => {
    state.connectionFindFirst.mockResolvedValue(connectionRow({ status: 'active' }));
    await updateConnection({
      connectionId: 'conn-1',
      userId: 'user-1',
      config: { baseUrl: 'https://api.example.com', listPath: '/contacts' },
    });
    expect(state.connectionUpdate.mock.calls[0][0].data.status).toBeUndefined();
  });

  it('rejects invalid updates honestly (bad mapping, bad policy, bad name)', async () => {
    await expect(
      updateConnection({
        connectionId: 'conn-1',
        userId: 'user-1',
        fieldMappings: [{ source: 'a', target: 'stage', transform: 'identity' }],
      })
    ).rejects.toThrowError(/Invalid field mappings/);
    await expect(
      updateConnection({ connectionId: 'conn-1', userId: 'user-1', conflictPolicy: 'chaos' as never })
    ).rejects.toThrowError(/conflictPolicy/);
    await expect(updateConnection({ connectionId: 'conn-1', userId: 'user-1', name: '' })).rejects.toThrowError(/name/);
    await expect(
      updateConnection({ connectionId: 'conn-1', userId: 'user-1', config: { baseUrl: 'http://x.example.com' } })
    ).rejects.toThrowError(/https/);
  });

  it('refuses to update a disconnected connection', async () => {
    state.connectionFindFirst.mockResolvedValue(connectionRow({ status: 'disconnected' }));
    await expect(
      updateConnection({ connectionId: 'conn-1', userId: 'user-1', name: 'X' })
    ).rejects.toThrowError(/disconnected/);
  });

  it('audits the update', async () => {
    await updateConnection({ connectionId: 'conn-1', userId: 'user-1', name: 'New name' });
    expect(state.auditCreate.mock.calls[0][0].data.action).toBe('integration_connection_updated');
  });
});

// ── Reads never expose credentials ──────────────────────────────────

describe('getConnection / listConnections — credential safety', () => {
  it('views expose credential PRESENCE only, never decrypted values', async () => {
    state.connectionFindFirst.mockResolvedValue(
      connectionRow({ credentialsEncrypted: encryptCredential(JSON.stringify({ apiKey: 'very-secret-1' })) })
    );
    const view = await getConnection({ connectionId: 'conn-1', userId: 'user-1' });
    expect(view.hasCredentials).toBe(true);
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain('very-secret-1');
    expect(serialized).not.toContain('credentialsEncrypted');
    expect(Object.keys(view)).not.toContain('credentialsEncrypted');
  });

  it('listConnections applies the same rule to every row', async () => {
    state.connectionFindMany.mockResolvedValue([
      connectionRow({ credentialsEncrypted: encryptCredential(JSON.stringify({ apiKey: 'very-secret-2' })) }),
    ]);
    const views = await listConnections({ userId: 'user-1' });
    expect(views).toHaveLength(1);
    expect(JSON.stringify(views)).not.toContain('very-secret-2');
    expect(views[0].hasCredentials).toBe(true);
  });

  it('parses config, mappings, cursor and health into usable shapes', async () => {
    state.connectionFindFirst.mockResolvedValue(
      connectionRow({
        config: JSON.stringify({ baseUrl: 'https://api.example.com', listPath: '/contacts' }),
        fieldMappings: JSON.stringify([{ source: 'name', target: 'businessName', transform: 'identity' }]),
        lastCursor: JSON.stringify({ pull: { offset: 5 } }),
        lastHealth: JSON.stringify({ ok: true, checkedAt: '2026-01-02T00:00:00Z', detail: 'fine' }),
      })
    );
    const view = await getConnection({ connectionId: 'conn-1', userId: 'user-1' });
    expect(view.config).toEqual({ baseUrl: 'https://api.example.com', listPath: '/contacts' });
    expect(view.fieldMappings[0].source).toBe('name');
    expect(view.lastCursor).toEqual({ pull: { offset: 5 } });
    expect(view.lastHealth.ok).toBe(true);
  });

  it('throws an honest not-found for another user connection', async () => {
    state.connectionFindFirst.mockResolvedValue(null);
    await expect(getConnection({ connectionId: 'conn-1', userId: 'user-2' })).rejects.toThrowError(/not accessible/);
  });

  it('listConnections is always scoped to the requesting user', async () => {
    await listConnections({ userId: 'user-2' });
    expect(state.connectionFindMany.mock.calls[0][0].where).toEqual({ userId: 'user-2' });
    await listConnections({ userId: 'user-3', orgId: 'org-9' });
    expect(state.connectionFindMany.mock.calls[1][0].where).toEqual({ userId: 'user-3', orgId: 'org-9' });
  });
});

// ── Delete ─────────────────────────────────────────────────────────

describe('deleteConnection', () => {
  it('disconnects first (revoking credentials) and then deletes, with audit', async () => {
    await deleteConnection({ connectionId: 'conn-1', userId: 'user-1' });
    expect(state.connectionUpdate.mock.calls[0][0].data.credentialsEncrypted).toBeNull();
    expect(state.connectionDelete).toHaveBeenCalledWith({ where: { id: 'conn-1' } });
    const actions = state.auditCreate.mock.calls.map((call) => call[0].data.action);
    expect(actions).toContain('integration_connection_disconnected');
    expect(actions).toContain('integration_connection_deleted');
  });

  it('does not double-disconnect an already-disconnected connection', async () => {
    state.connectionFindFirst.mockResolvedValue(connectionRow({ status: 'disconnected', credentialsEncrypted: null }));
    await deleteConnection({ connectionId: 'conn-1', userId: 'user-1' });
    expect(state.connectionUpdate).not.toHaveBeenCalled();
    expect(state.connectionDelete).toHaveBeenCalledTimes(1);
  });
});
