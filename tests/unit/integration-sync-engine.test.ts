// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Integration Sync Engine (NEW-08)
// Covers: pull happy path (create/update/skip counters), cursor
// persistence + resume mid-run, failure keeps last good cursor,
// maxRecords cap, the full conflict-policy matrix (incl. pending
// SyncConflict rows for manual/newest_wins-unresolvable and conflict
// dedupe), linkage tiers for duplicate prevention, push success +
// honest failure reporting (not thrown) + retry queue, tenant guard,
// status guard, run status transitions, lastHealth + auto-pause.
// ZERO real network: csv_source is offline; generic_rest runs through
// fake transports.
// ═══════════════════════════════════════════════════════════════════

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  connectionFindFirst: vi.fn(),
  connectionUpdate: vi.fn(),
  syncRunCreate: vi.fn(),
  syncRunUpdate: vi.fn(),
  conflictFindFirst: vi.fn(),
  conflictCreate: vi.fn(),
  conflictUpdate: vi.fn(),
  leadFindFirst: vi.fn(),
  leadCreate: vi.fn(),
  leadUpdate: vi.fn(),
  leadFindMany: vi.fn(),
  auditCreate: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    integrationConnection: {
      findFirst: state.connectionFindFirst,
      update: state.connectionUpdate,
    },
    syncRun: {
      create: state.syncRunCreate,
      update: state.syncRunUpdate,
    },
    syncConflict: {
      findFirst: state.conflictFindFirst,
      create: state.conflictCreate,
      update: state.conflictUpdate,
    },
    lead: {
      findFirst: state.leadFindFirst,
      create: state.leadCreate,
      update: state.leadUpdate,
      findMany: state.leadFindMany,
    },
    auditLog: { create: state.auditCreate },
  },
}));

import { runSync } from '@/lib/integrations/sync-engine';
import type { Transport } from '@/lib/integrations/connector-registry';

const inertTransport: Transport = {
  fetch: async () => ({ status: 200, bodyText: '[]' }),
};

function fakeTransport(status: number, body: unknown): Transport {
  const bodyText = JSON.stringify(body);
  return {
    fetch: async () => ({ status, bodyText }),
  };
}

// ── Fixtures ────────────────────────────────────────────────────────

function connectionFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'conn-1',
    userId: 'user-1',
    orgId: null,
    connectorId: 'csv_source',
    name: 'CSV Import',
    status: 'active',
    credentialsEncrypted: null,
    config: JSON.stringify({ csvContent: 'id,company,email\n1,Acme,a@b.c\n2,Beta,x@y.z', idColumn: 'id' }),
    fieldMappings: JSON.stringify([
      { source: 'company', target: 'businessName', transform: 'identity' },
      { source: 'email', target: 'email', transform: 'identity' },
    ]),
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

function leadFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'lead-1',
    userId: 'user-1',
    businessName: 'Acme',
    website: null,
    email: 'a@b.c',
    phone: null,
    city: null,
    country: null,
    niche: null,
    ownerName: null,
    notes: null,
    tags: '[]',
    source: 'manual',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-06-01T00:00:00Z'),
    ...overrides,
  };
}

const CSV_TWO_ROWS = 'id,company,email\n1,Acme,a@b.c\n2,Beta,x@y.z';
const CSV_ONE_ROW_CHANGED = 'id,company,email\n1,Acme,changed@b.c';

function csvConnection(overrides: Record<string, unknown> = {}) {
  return connectionFixture({
    config: JSON.stringify({ csvContent: CSV_TWO_ROWS, idColumn: 'id' }),
    ...overrides,
  });
}

function restConnection(overrides: Record<string, unknown> = {}) {
  return connectionFixture({
    connectorId: 'generic_rest',
    config: JSON.stringify({ baseUrl: 'https://api.example.com', listPath: '/contacts' }),
    ...overrides,
  });
}

/** One remote record over generic_rest with a modifiedAt timestamp. */
function restBody(records: Record<string, unknown>[]) {
  return { records };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.connectionFindFirst.mockResolvedValue(csvConnection());
  state.syncRunCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'run-1',
    ...data,
  }));
  state.syncRunUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'run-1',
    ...data,
  }));
  state.connectionUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...csvConnection(),
    ...data,
  }));
  state.leadFindFirst.mockResolvedValue(null);
  state.leadCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'lead-new',
    ...data,
  }));
  state.leadUpdate.mockImplementation(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => ({
    id: where.id,
    ...data,
  }));
  state.leadFindMany.mockResolvedValue([]);
  state.conflictFindFirst.mockResolvedValue(null);
  state.conflictCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'conflict-1',
    ...data,
  }));
  state.conflictUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'conflict-1',
    ...data,
  }));
  state.auditCreate.mockResolvedValue({ id: 'audit-1' });
});

// ── Guards ─────────────────────────────────────────────────────────

describe('runSync — guards', () => {
  it('throws an honest error when the connection does not belong to the user (tenant guard)', async () => {
    state.connectionFindFirst.mockResolvedValue(null);
    await expect(
      runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport })
    ).rejects.toThrowError(/not accessible for this user/);
  });

  it('refuses to sync a connection that is not active (human-approval boundary)', async () => {
    state.connectionFindFirst.mockResolvedValue(csvConnection({ status: 'draft' }));
    await expect(
      runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport })
    ).rejects.toThrowError(/status "active"/);
    expect(state.syncRunCreate).not.toHaveBeenCalled();
  });

  it('throws an honest error for an unknown connector', async () => {
    state.connectionFindFirst.mockResolvedValue(csvConnection({ connectorId: 'nope' }));
    await expect(
      runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport })
    ).rejects.toThrowError(/Unknown connector "nope"/);
  });

  it('refuses push for connectors without push capability', async () => {
    state.connectionFindFirst.mockResolvedValue(csvConnection({ syncDirection: 'push' }));
    await expect(
      runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport })
    ).rejects.toThrowError(/does not support push/);
  });
});

// ── Pull: happy path + counters ────────────────────────────────────

describe('runSync — pull happy path', () => {
  it('creates leads with provenance (source + ext marker tag) and reports counters', async () => {
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });

    expect(result.ok).toBe(true);
    expect(result.status).toBe('completed');
    expect(result.counts).toEqual({
      processed: 2,
      created: 2,
      updated: 0,
      skipped: 0,
      conflictsDetected: 0,
    });
    expect(state.leadCreate).toHaveBeenCalledTimes(2);
    const firstCreate = state.leadCreate.mock.calls[0][0].data;
    expect(firstCreate.businessName).toBe('Acme');
    expect(firstCreate.email).toBe('a@b.c');
    expect(firstCreate.userId).toBe('user-1');
    expect(firstCreate.source).toBe('integration:csv_source');
    expect(JSON.parse(firstCreate.tags)).toEqual(['ext:csv_source:1']);
  });

  it('records a running sync run and completes it with counters and finishedAt', async () => {
    await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });
    expect(state.syncRunCreate.mock.calls[0][0].data.status).toBe('running');
    expect(state.syncRunCreate.mock.calls[0][0].data.direction).toBe('pull');
    const finalUpdate = state.syncRunUpdate.mock.calls[state.syncRunUpdate.mock.calls.length - 1][0].data;
    expect(finalUpdate.status).toBe('completed');
    expect(finalUpdate.recordsCreated).toBe(2);
    expect(finalUpdate.finishedAt).toBeInstanceOf(Date);
  });

  it('updates lastHealth with ok:true and a detail summary on completion', async () => {
    await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });
    const lastCall = state.connectionUpdate.mock.calls[state.connectionUpdate.mock.calls.length - 1][0].data;
    const health = JSON.parse(lastCall.lastHealth);
    expect(health.ok).toBe(true);
    expect(health.checkedAt).toBeDefined();
    expect(health.detail).toContain('2 processed');
  });

  it('writes a best-effort audit entry for the run', async () => {
    await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });
    const audit = state.auditCreate.mock.calls[0][0].data;
    expect(audit.action).toBe('integration_sync_run');
    expect(audit.userId).toBe('user-1');
    expect(audit.resourceId).toBe('conn-1');
  });

  it('skips records with no businessName after mapping, with an honest diagnostic', async () => {
    state.connectionFindFirst.mockResolvedValue(
      connectionFixture({
        config: JSON.stringify({ csvContent: 'id,company\n1,\n2,Beta Corp', idColumn: 'id' }),
        fieldMappings: JSON.stringify([{ source: 'company', target: 'businessName', transform: 'identity' }]),
      })
    );
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });
    expect(result.counts.created).toBe(1);
    expect(result.counts.skipped).toBe(1);
    expect(result.diagnostics.join(' ')).toContain('businessName');
  });
});

// ── Pull: cursor persistence and resume ────────────────────────────

describe('runSync — cursor persistence / recovery', () => {
  it('persists the pull cursor per batch and updates connection.lastCursor', async () => {
    await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });
    const lastCall = state.connectionUpdate.mock.calls[state.connectionUpdate.mock.calls.length - 1][0].data;
    const cursor = JSON.parse(lastCall.lastCursor);
    expect(cursor.pull).toEqual({ offset: 2 });
  });

  it('resumes from the persisted cursor on the next run (maxRecords cap split across runs)', async () => {
    // Run 1: capped at 1 record → cursor { offset: 1 }.
    const run1 = await runSync({
      connectionId: 'conn-1',
      userId: 'user-1',
      transport: inertTransport,
      maxRecords: 1,
    });
    expect(run1.counts).toMatchObject({ processed: 1, created: 1 });
    expect(run1.cursor.pull).toEqual({ offset: 1 });
    expect(run1.diagnostics.join(' ')).toContain('maxRecords cap');

    // Run 2: resumes at offset 1 and processes only the remaining row.
    state.connectionFindFirst.mockResolvedValue(csvConnection({ lastCursor: JSON.stringify({ pull: { offset: 1 } }) }));
    const run2 = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });
    expect(run2.counts).toMatchObject({ processed: 1, created: 1 });
    expect(run2.cursor.pull).toEqual({ offset: 2 });
    expect(state.leadCreate).toHaveBeenCalledTimes(2);
    const secondBusinessName = state.leadCreate.mock.calls[1][0].data.businessName;
    expect(secondBusinessName).toBe('Beta');
  });

  it('a failed mid-batch run keeps the last good cursor (rerun resumes safely)', async () => {
    state.leadCreate.mockImplementationOnce(async () => ({ id: 'lead-1' }));
    state.leadCreate.mockRejectedValueOnce(new Error('database write failed'));
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });

    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('database write failed');
    // Cursor was never advanced past the failing batch.
    const lastCall = state.connectionUpdate.mock.calls[state.connectionUpdate.mock.calls.length - 1][0].data;
    expect(JSON.parse(lastCall.lastCursor)).toEqual({});
    const finalRunUpdate = state.syncRunUpdate.mock.calls[state.syncRunUpdate.mock.calls.length - 1][0].data;
    expect(finalRunUpdate.status).toBe('failed');
    expect(finalRunUpdate.error).toContain('database write failed');
  });

  it('records a failed lastHealth and keeps partial counters on failure', async () => {
    state.leadCreate.mockRejectedValue(new Error('insert failed'));
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });
    expect(result.ok).toBe(false);
    const lastCall = state.connectionUpdate.mock.calls[state.connectionUpdate.mock.calls.length - 1][0].data;
    const health = JSON.parse(lastCall.lastHealth);
    expect(health.ok).toBe(false);
    expect(health.detail).toContain('insert failed');
  });

  it('auto-pauses the connection after repeated consecutive failures', async () => {
    state.connectionFindFirst.mockResolvedValue(
      csvConnection({ lastHealth: JSON.stringify({ ok: false, checkedAt: '2026-01-01T00:00:00Z', detail: 'x', consecutiveFailures: 2 }) })
    );
    state.leadCreate.mockRejectedValue(new Error('insert failed'));
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });
    expect(result.ok).toBe(false);
    const lastCall = state.connectionUpdate.mock.calls[state.connectionUpdate.mock.calls.length - 1][0].data;
    const health = JSON.parse(lastCall.lastHealth);
    expect(health.consecutiveFailures).toBe(3);
    expect(lastCall.status).toBe('paused');
  });

  it('resets the consecutive-failure counter on success', async () => {
    state.connectionFindFirst.mockResolvedValue(
      csvConnection({ lastHealth: JSON.stringify({ ok: false, checkedAt: '2026-01-01T00:00:00Z', detail: 'x', consecutiveFailures: 2 }) })
    );
    await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });
    const lastCall = state.connectionUpdate.mock.calls[state.connectionUpdate.mock.calls.length - 1][0].data;
    const health = JSON.parse(lastCall.lastHealth);
    expect(health.consecutiveFailures).toBe(0);
  });
});

// ── Pull: duplicate prevention (linkage tiers) ─────────────────────

describe('runSync — lead linkage (duplicate prevention)', () => {
  const rows = 'id,company,email,city\n1,Acme,a@b.c,Springfield\n2,Other,o@z.z,Shelbyville';

  function lookupConnection(policy = 'manual') {
    return connectionFixture({
      config: JSON.stringify({ csvContent: rows, idColumn: 'id' }),
      fieldMappings: JSON.stringify([
        { source: 'company', target: 'businessName', transform: 'identity' },
        { source: 'email', target: 'email', transform: 'identity' },
        { source: 'city', target: 'city', transform: 'identity' },
      ]),
      conflictPolicy: policy,
    });
  }

  it('links via the ext marker tag (tier 1) and skips when nothing changed', async () => {
    state.connectionFindFirst.mockResolvedValue(lookupConnection('source_wins'));
    state.leadFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      const tagsFilter = where.tags as { contains?: string } | undefined;
      if (tagsFilter && String(tagsFilter.contains).includes('ext:csv_source:1')) {
        return leadFixture({ tags: '["ext:csv_source:1"]', city: 'Springfield' });
      }
      return null;
    });
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });
    expect(result.counts).toMatchObject({ created: 1, skipped: 1, updated: 0 });
    // The marker-matched lead was skipped (identical data) and a new lead
    // was only created for the second row.
    expect(state.leadCreate).toHaveBeenCalledTimes(1);
    expect(state.leadCreate.mock.calls[0][0].data.businessName).toBe('Other');
  });

  it('links via exact email (tier 2) and applies a remote-newer update', async () => {
    state.connectionFindFirst.mockResolvedValue(restConnection({
      conflictPolicy: 'manual',
      fieldMappings: JSON.stringify([
        { source: 'name', target: 'businessName', transform: 'identity' },
        { source: 'email', target: 'email', transform: 'identity' },
      ]),
    }));
    const transport = fakeTransport(200, restBody([
      { id: 'a', updatedAt: '2026-07-01T00:00:00Z', name: 'Acme Renamed', email: 'a@b.c' },
    ]));
    state.leadFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      if (where.email === 'a@b.c') return leadFixture();
      return null;
    });
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport });
    expect(result.counts).toMatchObject({ updated: 1, created: 0, conflictsDetected: 0 });
    const updateCall = state.leadUpdate.mock.calls[0][0];
    expect(updateCall.where.id).toBe('lead-1');
    expect(updateCall.data.businessName).toBe('Acme Renamed');
    // The marker tag is backfilled for stable tier-1 linkage.
    expect(JSON.parse(updateCall.data.tags)).toContain('ext:generic_rest:a');
  });

  it('links via businessName + city dedupe key (tier 3) and does not merge different cities', async () => {
    state.connectionFindFirst.mockResolvedValue(lookupConnection('manual'));
    // An existing 'Acme' lead in Springfield matches the dedupe key.
    state.leadFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      if (where.businessName === 'Acme') return leadFixture({ city: 'Springfield' });
      return null;
    });
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });
    // Row 1 matched the existing lead (identical data → skipped);
    // row 2 (different business + city) was created.
    expect(result.counts).toMatchObject({ skipped: 1, created: 1 });
  });

  it('does NOT match a same-name lead from a different city (creates instead)', async () => {
    state.connectionFindFirst.mockResolvedValue(lookupConnection('manual'));
    state.leadFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      if (where.businessName === 'Acme') return leadFixture({ city: 'Shelbyville' }); // same name, other city
      return null;
    });
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });
    expect(result.counts).toMatchObject({ created: 2, skipped: 0 });
    expect(state.leadCreate).toHaveBeenCalledTimes(2);
  });
});

// ── Pull: conflict matrix ───────────────────────────────────────────

describe('runSync — conflict policy matrix', () => {
  function conflictSetup(policy: string, options: { remoteUpdatedAt?: string } = {}) {
    state.connectionFindFirst.mockResolvedValue(
      restConnection({
        conflictPolicy: policy,
        fieldMappings: JSON.stringify([
          { source: 'name', target: 'businessName', transform: 'identity' },
          { source: 'email', target: 'email', transform: 'identity' },
        ]),
      })
    );
    const transport = fakeTransport(
      200,
      restBody([
        {
          id: 'a',
          ...(options.remoteUpdatedAt ? { updatedAt: options.remoteUpdatedAt } : {}),
          name: 'Acme Renamed',
          email: 'a@b.c',
        },
      ])
    );
    state.leadFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      if (where.email === 'a@b.c') return leadFixture(); // local updatedAt: 2026-06-01
      return null;
    });
    return transport;
  }

  it('remote strictly newer → applies the update without counting a conflict', async () => {
    const transport = conflictSetup('manual', { remoteUpdatedAt: '2026-07-01T00:00:00Z' });
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport });
    expect(result.counts).toMatchObject({ updated: 1, conflictsDetected: 0, skipped: 0 });
    expect(state.conflictCreate).not.toHaveBeenCalled();
  });

  it('manual policy → pending SyncConflict row, nothing applied, never silently overwritten', async () => {
    const transport = conflictSetup('manual', { remoteUpdatedAt: '2026-05-01T00:00:00Z' }); // local newer
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport });
    expect(result.counts).toMatchObject({ skipped: 1, conflictsDetected: 1, updated: 0 });
    expect(result.pendingConflicts).toBe(1);
    expect(state.leadUpdate).not.toHaveBeenCalled();
    expect(state.conflictCreate).toHaveBeenCalledTimes(1);
    const conflictData = state.conflictCreate.mock.calls[0][0].data;
    expect(conflictData).toMatchObject({
      connectionId: 'conn-1',
      entityType: 'lead',
      externalId: 'a',
      localId: 'lead-1',
      status: 'pending',
    });
    const localSnapshot = JSON.parse(conflictData.localSnapshot);
    const remoteSnapshot = JSON.parse(conflictData.remoteSnapshot);
    expect(localSnapshot.businessName).toBe('Acme');
    expect(remoteSnapshot.businessName).toBe('Acme Renamed');
  });

  it('source_wins → applies the remote diff and counts the conflict', async () => {
    const transport = conflictSetup('source_wins', { remoteUpdatedAt: '2026-05-01T00:00:00Z' });
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport });
    expect(result.counts).toMatchObject({ updated: 1, conflictsDetected: 1, skipped: 0 });
    expect(state.conflictCreate).not.toHaveBeenCalled();
    expect(state.leadUpdate.mock.calls[0][0].data.businessName).toBe('Acme Renamed');
  });

  it('target_wins → keeps the local lead and counts the conflict', async () => {
    const transport = conflictSetup('target_wins', { remoteUpdatedAt: '2026-05-01T00:00:00Z' });
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport });
    expect(result.counts).toMatchObject({ skipped: 1, conflictsDetected: 1, updated: 0 });
    expect(state.leadUpdate).not.toHaveBeenCalled();
    expect(state.conflictCreate).not.toHaveBeenCalled();
  });

  it('newest_wins with comparable timestamps keeps the newer side (local newer → keep local)', async () => {
    const transport = conflictSetup('newest_wins', { remoteUpdatedAt: '2026-05-01T00:00:00Z' });
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport });
    expect(result.counts).toMatchObject({ skipped: 1, conflictsDetected: 1 });
    expect(state.leadUpdate).not.toHaveBeenCalled();
    expect(state.conflictCreate).not.toHaveBeenCalled();
  });

  it('newest_wins with a missing remote timestamp degrades to a pending manual conflict', async () => {
    const transport = conflictSetup('newest_wins'); // no updatedAt
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport });
    expect(result.counts).toMatchObject({ skipped: 1, conflictsDetected: 1 });
    expect(result.pendingConflicts).toBe(1);
    expect(state.conflictCreate).toHaveBeenCalledTimes(1);
  });

  it('refreshes an existing pending conflict instead of creating a duplicate row', async () => {
    state.conflictFindFirst.mockResolvedValue({ id: 'conflict-existing', externalId: 'a', status: 'pending' });
    const transport = conflictSetup('manual', { remoteUpdatedAt: '2026-05-01T00:00:00Z' });
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport });
    expect(state.conflictCreate).not.toHaveBeenCalled();
    expect(state.conflictUpdate).toHaveBeenCalledTimes(1);
    expect(state.conflictUpdate.mock.calls[0][0].where.id).toBe('conflict-existing');
    expect(result.pendingConflicts).toBe(1);
  });

  it('csv (no timestamps) with manual policy also produces a pending conflict', async () => {
    state.connectionFindFirst.mockResolvedValue(csvConnection({
      conflictPolicy: 'manual',
      config: JSON.stringify({ csvContent: CSV_ONE_ROW_CHANGED, idColumn: 'id' }),
    }));
    state.leadFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      if (where.email === 'changed@b.c') return null;
      if (where.businessName === 'Acme') return leadFixture();
      return null;
    });
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });
    expect(result.counts).toMatchObject({ conflictsDetected: 1, skipped: 1 });
    expect(state.conflictCreate).toHaveBeenCalledTimes(1);
  });
});

// ── Push ───────────────────────────────────────────────────────────

describe('runSync — push', () => {
  function pushConnection(overrides: Record<string, unknown> = {}) {
    return restConnection({
      syncDirection: 'push',
      fieldMappings: JSON.stringify([
        { source: 'name', target: 'businessName', transform: 'identity' },
        { source: 'mail', target: 'email', transform: 'identity' },
      ]),
      ...overrides,
    });
  }

  it('pushes mapped fields of leads updated since the cursor and reports delivered counts', async () => {
    state.connectionFindFirst.mockResolvedValue(pushConnection());
    state.leadFindMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      if (where.id) return []; // no retry queue
      return [
        leadFixture({ id: 'lead-a', businessName: 'Acme', email: 'a@b.c', tags: '["ext:generic_rest:ext-9"]', updatedAt: new Date('2026-07-01T00:00:00Z') }),
        leadFixture({ id: 'lead-b', businessName: 'Beta', email: 'x@y.z', tags: '[]', updatedAt: new Date('2026-07-02T00:00:00Z') }),
      ];
    });
    const fetchCalls: { url: string; init: Record<string, unknown> }[] = [];
    const transport: Transport = {
      fetch: async (url, init) => {
        fetchCalls.push({ url, init: init as Record<string, unknown> });
        return { status: 200, bodyText: JSON.stringify({ ok: true }) };
      },
    };

    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport, direction: 'push' });
    expect(result.ok).toBe(true);
    expect(result.counts).toMatchObject({ processed: 2, updated: 2 });
    expect(fetchCalls).toHaveLength(1);
    const body = JSON.parse(String(fetchCalls[0].init.body));
    expect(body.records).toHaveLength(2);
    expect(body.records[0]).toEqual({ id: 'ext-9', name: 'Acme', mail: 'a@b.c' }); // marker as externalId
    expect(body.records[1]).toEqual({ id: 'lead-b', name: 'Beta', mail: 'x@y.z' }); // lead id fallback
    // cursor advances past the last pushed updatedAt
    expect(result.cursor.push).toEqual({ since: '2026-07-02T00:00:00.000Z', retryIds: [] });
  });

  it('reports push failures honestly in the run summary instead of throwing', async () => {
    state.connectionFindFirst.mockResolvedValue(pushConnection());
    state.leadFindMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      if (where.id) return [];
      return [
        leadFixture({ id: 'lead-a', businessName: 'Acme', email: 'a@b.c', updatedAt: new Date('2026-07-01T00:00:00Z') }),
        leadFixture({ id: 'lead-b', businessName: 'Beta', email: 'x@y.z', updatedAt: new Date('2026-07-02T00:00:00Z') }),
      ];
    });
    const result = await runSync({
      connectionId: 'conn-1',
      userId: 'user-1',
      transport: fakeTransport(500, { error: 'boom' }),
      direction: 'push',
    });
    expect(result.ok).toBe(true); // the run completed; failures are reported
    expect(result.counts).toMatchObject({ processed: 2, updated: 0 });
    expect(result.error).toContain('failed delivery');
    const finalRunUpdate = state.syncRunUpdate.mock.calls[state.syncRunUpdate.mock.calls.length - 1][0].data;
    expect(finalRunUpdate.error).toContain('failed delivery');
    // Both failed records are queued for retry in the cursor.
    expect(result.cursor.push?.retryIds).toEqual(['lead-a', 'lead-b']);
  });

  it('retries previously failed records from the cursor retry queue', async () => {
    state.connectionFindFirst.mockResolvedValue(
      pushConnection({ lastCursor: JSON.stringify({ push: { since: '1970-01-01T00:00:00.000Z', retryIds: ['lead-a'] } }) })
    );
    state.leadFindMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      const idFilter = where.id as { in?: string[] } | undefined;
      if (idFilter && idFilter.in) {
        expect(idFilter.in).toEqual(['lead-a']);
        return [leadFixture({ id: 'lead-a', businessName: 'Acme', email: 'a@b.c', updatedAt: new Date('2026-06-01T00:00:00Z') })];
      }
      return [];
    });
    const fetchCalls: { init: Record<string, unknown> }[] = [];
    const transport: Transport = {
      fetch: async (_url, init) => {
        fetchCalls.push({ init: init as Record<string, unknown> });
        return { status: 200, bodyText: JSON.stringify({ ok: true }) };
      },
    };
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport, direction: 'push' });
    expect(result.counts).toMatchObject({ processed: 1, updated: 1 });
    expect(JSON.parse(String(fetchCalls[0].init.body)).records[0].id).toBe('lead-a'); // no marker → lead id used as externalId
    expect(result.cursor.push?.retryIds).toEqual([]); // delivered → cleared
  });

  it('completes an empty push honestly with zero counts', async () => {
    state.connectionFindFirst.mockResolvedValue(pushConnection());
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport, direction: 'push' });
    expect(result.ok).toBe(true);
    expect(result.counts).toMatchObject({ processed: 0, updated: 0 });
  });
});

// ── Direction resolution ───────────────────────────────────────────

describe('runSync — direction resolution', () => {
  it('uses the explicit direction parameter over the connection default', async () => {
    state.connectionFindFirst.mockResolvedValue(csvConnection({ syncDirection: 'pull' }));
    // push on a csv_source connection → honest capability error
    await expect(
      runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport, direction: 'push' })
    ).rejects.toThrowError(/does not support push/);
  });

  it('bidirectional connections default to pull (push is an explicit leg)', async () => {
    state.connectionFindFirst.mockResolvedValue(csvConnection({ syncDirection: 'bidirectional' }));
    const result = await runSync({ connectionId: 'conn-1', userId: 'user-1', transport: inertTransport });
    expect(result.direction).toBe('pull');
    expect(state.syncRunCreate.mock.calls[0][0].data.direction).toBe('pull');
  });
});
