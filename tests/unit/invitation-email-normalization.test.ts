import { describe, expect, it } from 'vitest';
import {
  assertInvitationRecipient,
  invitationEmailsMatch,
  normalizeInvitationEmail,
} from '@/lib/invitation-recipient-guard';

describe('invitation email normalization', () => {
  it('trims and lowercases email addresses consistently', () => {
    expect(normalizeInvitationEmail('  USER@Example.COM  ')).toBe('user@example.com');
  });

  it('matches addresses regardless of case and surrounding whitespace', () => {
    expect(invitationEmailsMatch(' User@Example.com ', 'user@example.COM')).toBe(true);
  });

  it('rejects a genuinely different recipient', () => {
    expect(invitationEmailsMatch('user@example.com', 'other@example.com')).toBe(false);
    expect(() => assertInvitationRecipient(
      { email: 'USER@example.com ', emailVerified: true },
      'other@example.com',
    )).toThrow('INVITATION_EMAIL_MISMATCH');
  });
});
