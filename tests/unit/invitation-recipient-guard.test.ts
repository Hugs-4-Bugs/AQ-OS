import { describe, expect, it } from 'vitest';
import { assertInvitationRecipient } from '@/lib/invitation-recipient-guard';

describe('assertInvitationRecipient', () => {
  const invitationEmail = 'member@example.com';

  it('accepts a verified account whose email matches case-insensitively', () => {
    expect(() => assertInvitationRecipient({ email: ' Member@Example.com ', emailVerified: true }, invitationEmail)).not.toThrow();
  });

  it('rejects a different account even when the invitation token is known', () => {
    expect(() => assertInvitationRecipient({ email: 'attacker@example.com', emailVerified: true }, invitationEmail))
      .toThrow('INVITATION_EMAIL_MISMATCH');
  });

  it('rejects an unverified matching email address', () => {
    expect(() => assertInvitationRecipient({ email: invitationEmail, emailVerified: false }, invitationEmail))
      .toThrow('INVITATION_EMAIL_NOT_VERIFIED');
  });

  it('rejects a missing authenticated account', () => {
    expect(() => assertInvitationRecipient(null, invitationEmail))
      .toThrow('INVITATION_ACCEPTING_USER_NOT_FOUND');
  });
});
