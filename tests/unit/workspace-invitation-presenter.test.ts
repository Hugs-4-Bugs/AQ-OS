import { describe, expect, it } from 'vitest';
import { toSafeWorkspaceInvitation } from '@/lib/workspace-invitation-presenter';

describe('toSafeWorkspaceInvitation', () => {
  it('omits the bearer token and returns only non-secret invitation metadata', () => {
    const createdAt = new Date('2026-12-10T00:00:00.000Z');
    const expiresAt = new Date('2026-12-17T00:00:00.000Z');
    const result = toSafeWorkspaceInvitation({
      token: 'bearer-secret-must-not-escape',
      id: 'invite-1',
      email: 'member@example.com',
      role: 'member',
      createdAt,
      expiresAt,
    });

    expect(result).toEqual({
      id: 'invite-1',
      email: 'member@example.com',
      role: 'member',
      createdAt,
      expiresAt,
    });
    expect(result).not.toHaveProperty('token');
  });
});
