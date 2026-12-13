import { beforeEach, describe, expect, it, vi } from 'vitest';

const { updateMany } = vi.hoisted(() => ({ updateMany: vi.fn() }));

vi.mock('@/lib/db', () => ({
  db: {
    organization: {
      updateMany: (...args: unknown[]) => updateMany(...args),
    },
  },
}));

import { reserveWorkspaceSeat, releaseWorkspaceSeat, syncWorkspaceSeatLimitForOwner } from '@/lib/workspace-seat-service';

describe('syncWorkspaceSeatLimitForOwner', () => {
  beforeEach(() => {
    updateMany.mockReset().mockResolvedValue({ count: 1 });
  });

  it.each([
    ['free', 1],
    ['starter', 1],
    ['pro', 3],
    ['elite', 10],
    ['unknown-plan', 1],
  ])('sets the %s plan seat cap to %i', async (plan, seatLimit) => {
    await expect(syncWorkspaceSeatLimitForOwner('owner-1', plan)).resolves.toBe(1);

    expect(updateMany).toHaveBeenCalledWith({
      where: { ownerId: 'owner-1' },
      data: { seatLimit },
    });
  });

  it('does not fail when the owner has no workspace', async () => {
    updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(syncWorkspaceSeatLimitForOwner('owner-without-org', 'pro')).resolves.toBe(0);
  });
});


describe('reserveWorkspaceSeat', () => {
  beforeEach(() => {
    updateMany.mockReset().mockResolvedValue({ count: 1 });
  });

  it('atomically increments only when the seat cap still matches the transaction read', async () => {
    const client = { organization: { updateMany } };

    await expect(reserveWorkspaceSeat(client as never, 'org-1', 3)).resolves.toBeUndefined();

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'org-1', seatLimit: 3, seatsReserved: { lt: 3 } },
      data: { seatsReserved: { increment: 1 } },
    });
  });

  it('rejects when capacity is exhausted or the seat cap changed concurrently', async () => {
    updateMany.mockResolvedValueOnce({ count: 0 });
    const client = { organization: { updateMany } };

    await expect(reserveWorkspaceSeat(client as never, 'org-1', 3))
      .rejects.toThrow('WORKSPACE_SEAT_LIMIT_REACHED');
  });
});


describe('releaseWorkspaceSeat', () => {
  beforeEach(() => {
    updateMany.mockReset().mockResolvedValue({ count: 1 });
  });

  it('decrements exactly one seat only when the workspace counter is positive', async () => {
    const client = { organization: { updateMany } };
    await expect(releaseWorkspaceSeat(client as never, 'org-1')).resolves.toBeUndefined();
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'org-1', seatsReserved: { gt: 0 } },
      data: { seatsReserved: { decrement: 1 } },
    });
  });

  it('fails closed when the reservation counter cannot release the expected seat', async () => {
    updateMany.mockResolvedValueOnce({ count: 0 });
    const client = { organization: { updateMany } };
    await expect(releaseWorkspaceSeat(client as never, 'org-1'))
      .rejects.toThrow('WORKSPACE_SEAT_COUNTER_INVARIANT_BROKEN');
  });
});
