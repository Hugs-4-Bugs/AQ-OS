/**
 * Enforce that a workspace invitation can only be redeemed by the account
 * that owns the invited, verified email address.
 */
export function normalizeInvitationEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function invitationEmailsMatch(left: string, right: string): boolean {
  return normalizeInvitationEmail(left) === normalizeInvitationEmail(right);
}

export function assertInvitationRecipient(
  user: { email: string; emailVerified: boolean } | null,
  invitationEmail: string,
): void {
  if (!user) throw new Error('INVITATION_ACCEPTING_USER_NOT_FOUND');
  if (!user.emailVerified) throw new Error('INVITATION_EMAIL_NOT_VERIFIED');
  if (!invitationEmailsMatch(user.email, invitationEmail)) {
    throw new Error('INVITATION_EMAIL_MISMATCH');
  }
}
