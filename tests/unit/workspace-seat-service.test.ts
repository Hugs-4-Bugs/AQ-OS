import { beforeEach, describe, expect, it, vi } from 'vitest';

const { updateMany } = vi.hoisted(() => ({ updateMany: vi.fn() }));

vi.mock('@/lib/db', () => ({
  db: {
    organization: {
      updateMany: (...args: unknown[]) => updateMany(...args),
    },
  },
}));

import { syncWorkspaceSeatLimitForOwner } from '@/lib/workspace-seat-service';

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
