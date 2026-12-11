/**
 * Enforce that a workspace invitation can only be redeemed by the account
 * that owns the invited, verified email address.
 */
export function assertInvitationRecipient(
  user: { email: string; emailVerified: boolean } | null,
  invitationEmail: string,
): void {
  if (!user) throw new Error('INVITATION_ACCEPTING_USER_NOT_FOUND');
  if (!user.emailVerified) throw new Error('INVITATION_EMAIL_NOT_VERIFIED');
  if (user.email.trim().toLowerCase() !== invitationEmail.trim().toLowerCase()) {
    throw new Error('INVITATION_EMAIL_MISMATCH');
  }
}
