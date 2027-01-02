// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Integration Conflict Service (NEW-08)
// Covers: listConflicts (tenant guard, pagination, status filter),
// resolveConflict for source_wins / target_wins / manual_merge /
// skipped (whitelisted fields only), resolution state + audit, and
// honest rejections (non-pending conflict, invalid manualData).
// ═══════════════════════════════════════════════════════════════════

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  connectionFindFirst: vi.fn(),
  conflictFindFirst: vi.fn(),
  conflictFindMany: vi.fn(),
  conflictCount: vi.fn(),
  conflictCreate: vi.fn(),
  conflictUpdate: vi.fn(),
  leadUpdate: vi.fn(),
  auditCreate: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    integrationConnection: { findFirst: state.connectionFindFirst },
    syncConflict: {
      findFirst: state.conflictFindFirst,
      findMany: state.conflictFindMany,
      count: state.conflictCount,
      create: state.conflictCreate,
      update: state.conflictUpdate,
    },
    lead: { update: state.leadUpdate },
    auditLog: { create: state.auditCreate },
  },
}));

import { listConflicts, resolveConflict } from '@/lib/integrations/conflict-service';

function conflictRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'conflict-1',
    connectionId: 'conn-1',
    runId: 'run-1',
    entityType: 'lead',
    externalId: 'a',
    localId: 'lead-1',
    localSnapshot: JSON.stringify({
      businessName: 'Acme',
      email: 'old@b.c',
      stage: 'discovered', // must never be applied
      updatedAt: '2026-06-01T00:00:00.000Z',
    }),
    remoteSnapshot: JSON.stringify({
      businessName: 'Acme Renamed',
      email: 'new@b.c',
      city: 'Springfield',
      stage: 'qualified', // must never be applied
      userId: 'evil', // must never be applied
      modifiedAt: '2026-05-01T00:00:00.000Z',
    }),
    status: 'pending',
    resolution: null,
    resolvedBy: null,
    resolvedAt: null,
    createdAt: new Date('2026-06-02T00:00:00Z'),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.connectionFindFirst.mockResolvedValue({ id: 'conn-1' });
  state.conflictFindFirst.mockResolvedValue(conflictRow());
  state.conflictFindMany.mockResolvedValue([conflictRow()]);
  state.conflictCount.mockResolvedValue(1);
  state.conflictUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...conflictRow(),
    ...data,
  }));
  state.leadUpdate.mockImplementation(
    async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => ({
      id: where.id,
      ...data,
    })
  );
  state.auditCreate.mockResolvedValue({ id: 'audit-1' });
});

// ── listConflicts ──────────────────────────────────────────────────

describe('listConflicts', () => {
  it('rejects a connection the user does not own (tenant guard)', async () => {
    state.connectionFindFirst.mockResolvedValue(null);
    await expect(listConflicts({ connectionId: 'conn-1', userId: 'user-2' })).rejects.toThrowError(
      /not accessible/
    );
  });

  it('lists conflicts for the connection with pagination metadata', async () => {
    const result = await listConflicts({ connectionId: 'conn-1', userId: 'user-1', page: 2, pageSize: 10 });
    expect(result.total).toBe(1);
    expect(result.page).toBe(2);
    expect(result.pageSize).toBe(10);
    expect(result.conflicts[0].id).toBe('conflict-1');
    expect(state.conflictFindMany.mock.calls[0][0]).toMatchObject({
      where: { connectionId: 'conn-1', status: 'pending' },
      skip: 10,
      take: 10,
    });
  });

  it('defaults to pending conflicts and supports status=all', async () => {
    await listConflicts({ connectionId: 'conn-1', userId: 'user-1' });
    expect(state.conflictFindMany.mock.calls[0][0].where).toEqual({ connectionId: 'conn-1', status: 'pending' });
    await listConflicts({ connectionId: 'conn-1', userId: 'user-1', status: 'all' });
    expect(state.conflictFindMany.mock.calls[1][0].where).toEqual({ connectionId: 'conn-1' });
  });

  it('parses snapshots into objects in the view', async () => {
    const result = await listConflicts({ connectionId: 'conn-1', userId: 'user-1' });
    expect(result.conflicts[0].localSnapshot).toMatchObject({ businessName: 'Acme' });
    expect(result.conflicts[0].remoteSnapshot).toMatchObject({ businessName: 'Acme Renamed' });
  });

  it('caps pageSize defensively', async () => {
    await listConflicts({ connectionId: 'conn-1', userId: 'user-1', pageSize: 5000 });
    expect(state.conflictFindMany.mock.calls[0][0].take).toBeLessThanOrEqual(100);
  });
});

// ── resolveConflict — source_wins ──────────────────────────────────

describe('resolveConflict — source_wins', () => {
  it('applies the remote snapshot to the lead with whitelisted fields ONLY', async () => {
    const result = await resolveConflict({
      conflictId: 'conflict-1',
      userId: 'user-1',
      resolution: 'source_wins',
    });
    expect(state.leadUpdate).toHaveBeenCalledTimes(1);
    const { where, data } = state.leadUpdate.mock.calls[0][0];
    expect(where).toEqual({ id: 'lead-1' });
    expect(data).toEqual({
      businessName: 'Acme Renamed',
      email: 'new@b.c',
      city: 'Springfield',
    });
    // Never applies internal/protected fields from the snapshot.
    expect(data).not.toHaveProperty('stage');
    expect(data).not.toHaveProperty('userId');
    expect(data).not.toHaveProperty('modifiedAt');
    expect(result.appliedFields.sort()).toEqual(['businessName', 'city', 'email']);
  });

  it('marks the conflict resolved with resolvedBy/resolvedAt and audits', async () => {
    const result = await resolveConflict({
      conflictId: 'conflict-1',
      userId: 'user-1',
      resolution: 'source_wins',
    });
    const data = state.conflictUpdate.mock.calls[0][0].data;
    expect(data.status).toBe('resolved');
    expect(data.resolution).toBe('source_wins');
    expect(data.resolvedBy).toBe('user-1');
    expect(data.resolvedAt).toBeInstanceOf(Date);
    expect(result.conflict.status).toBe('resolved');
    expect(state.auditCreate.mock.calls[0][0].data.action).toBe('integration_conflict_resolved');
  });

  it('fails honestly when the remote snapshot has no whitelisted fields', async () => {
    state.conflictFindFirst.mockResolvedValue(
      conflictRow({ remoteSnapshot: JSON.stringify({ stage: 'qualified', userId: 'x' }) })
    );
    await expect(
      resolveConflict({ conflictId: 'conflict-1', userId: 'user-1', resolution: 'source_wins' })
    ).rejects.toThrowError(/no whitelisted lead fields/);
  });
});

// ── resolveConflict — target_wins ─────────────────────────────────

describe('resolveConflict — target_wins', () => {
  it('keeps the local lead untouched and records the resolution', async () => {
    const result = await resolveConflict({
      conflictId: 'conflict-1',
      userId: 'user-1',
      resolution: 'target_wins',
    });
    expect(state.leadUpdate).not.toHaveBeenCalled();
    expect(result.conflict.status).toBe('resolved');
    expect(result.conflict.resolution).toBe('target_wins');
    expect(result.appliedFields).toEqual([]);
  });
});

// ── resolveConflict — manual_merge ─────────────────────────────────

describe('resolveConflict — manual_merge', () => {
  it('applies ONLY the provided whitelisted manualData', async () => {
    const result = await resolveConflict({
      conflictId: 'conflict-1',
      userId: 'user-1',
      resolution: 'manual_merge',
      manualData: { businessName: 'Merged Name', notes: 'kept local notes' },
    });
    expect(state.leadUpdate.mock.calls[0][0].data).toEqual({
      businessName: 'Merged Name',
      notes: 'kept local notes',
    });
    expect(result.appliedFields.sort()).toEqual(['businessName', 'notes']);
    expect(result.conflict.status).toBe('resolved');
  });

  it('rejects manual_merge without manualData', async () => {
    await expect(
      resolveConflict({ conflictId: 'conflict-1', userId: 'user-1', resolution: 'manual_merge' })
    ).rejects.toThrowError(/requires manualData/);
  });

  it('rejects manualData with non-whitelisted fields', async () => {
    await expect(
      resolveConflict({
        conflictId: 'conflict-1',
        userId: 'user-1',
        resolution: 'manual_merge',
        manualData: { stage: 'qualified' },
      })
    ).rejects.toThrowError(/"stage" is not an allowed Lead field/);
    expect(state.leadUpdate).not.toHaveBeenCalled();
  });

  it('rejects empty manualData (nothing would be applied)', async () => {
    await expect(
      resolveConflict({
        conflictId: 'conflict-1',
        userId: 'user-1',
        resolution: 'manual_merge',
        manualData: { email: null },
      })
    ).rejects.toThrowError(/at least one non-empty/);
  });
});

// ── resolveConflict — skipped + guards ─────────────────────────────

describe('resolveConflict — skipped and guards', () => {
  it('marks a conflict skipped without touching the lead', async () => {
    const result = await resolveConflict({
      conflictId: 'conflict-1',
      userId: 'user-1',
      resolution: 'skipped',
    });
    expect(state.leadUpdate).not.toHaveBeenCalled();
    expect(result.conflict.status).toBe('skipped');
    expect(state.auditCreate.mock.calls[0][0].data.action).toBe('integration_conflict_skipped');
  });

  it('rejects an invalid resolution value', async () => {
    await expect(
      resolveConflict({ conflictId: 'conflict-1', userId: 'user-1', resolution: 'chaos' as never })
    ).rejects.toThrowError(/resolution must be one of/);
  });

  it('rejects resolving a conflict that is not pending', async () => {
    state.conflictFindFirst.mockResolvedValue(conflictRow({ status: 'resolved', resolution: 'target_wins' }));
    await expect(
      resolveConflict({ conflictId: 'conflict-1', userId: 'user-1', resolution: 'source_wins' })
    ).rejects.toThrowError(/already resolved/);
  });

  it('rejects a conflict whose connection belongs to another user (tenant guard)', async () => {
    // The conflict exists, but the connection lookup for user-2 fails.
    state.connectionFindFirst.mockResolvedValue(null);
    await expect(
      resolveConflict({ conflictId: 'conflict-1', userId: 'user-2', resolution: 'source_wins' })
    ).rejects.toThrowError(/not accessible/);
    expect(state.leadUpdate).not.toHaveBeenCalled();
  });

  it('rejects an unknown conflict id honestly', async () => {
    state.conflictFindFirst.mockResolvedValue(null);
    await expect(
      resolveConflict({ conflictId: 'missing', userId: 'user-1', resolution: 'target_wins' })
    ).rejects.toThrowError(/Sync conflict not found/);
  });

  it('refuses source_wins when the conflict has no linked local lead', async () => {
    state.conflictFindFirst.mockResolvedValue(conflictRow({ localId: null }));
    await expect(
      resolveConflict({ conflictId: 'conflict-1', userId: 'user-1', resolution: 'source_wins' })
    ).rejects.toThrowError(/no linked local lead/);
  });
});
