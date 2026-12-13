import { describe, expect, it } from 'vitest';
import { getInvitationAcceptanceHttpError } from '@/lib/invitation-http-error';

describe('invitation acceptance HTTP errors', () => {
  it.each([
    ['You already belong to an organization', 409],
    ['You are already a member of this organization', 409],
    ['You already belong to another organization', 409],
    ['Invitation is no longer valid or its seat reservation was released', 409],
    ['Invitation has expired', 410],
    ['Invitation has already been accepted', 409],
    ['Invalid invitation token', 404],
    ['INVITATION_EMAIL_MISMATCH', 403],
    ['INVITATION_EMAIL_NOT_VERIFIED', 403],
    ['INVITATION_ACCEPTING_USER_NOT_FOUND', 401],
    ['INVALID_INVITATION_ROLE', 409],
  ])('maps expected rejection "%s" to HTTP %i', (message, status) => {
    expect(getInvitationAcceptanceHttpError(new Error(message))?.status).toBe(status);
  });

  it('does not disguise unexpected infrastructure failures as client errors', () => {
    expect(getInvitationAcceptanceHttpError(new Error('database connection lost'))).toBeNull();
    expect(getInvitationAcceptanceHttpError('unexpected')).toBeNull();
  });
});
