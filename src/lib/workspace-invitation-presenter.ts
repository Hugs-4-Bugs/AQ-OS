/**
 * Safe response projection for workspace invitations.
 *
 * Invitation tokens are bearer credentials and must never be returned by
 * general API response projections. The delivery subsystem owns recipient delivery.
 */
export interface WorkspaceInvitationSummaryInput {
  token: string;
  id: string;
  email: string;
  role: string;
  createdAt: Date;
  expiresAt: Date;
}

export function toSafeWorkspaceInvitation(invitation: WorkspaceInvitationSummaryInput) {
  return {
    id: invitation.id,
    email: invitation.email,
    role: invitation.role,
    createdAt: invitation.createdAt,
    expiresAt: invitation.expiresAt,
  };
}
