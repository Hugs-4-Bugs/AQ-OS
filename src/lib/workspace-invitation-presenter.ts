/**
 * Safe response projection for workspace invitations.
 *
 * Invitation tokens are bearer credentials. They may be returned once to the
 * authorized inviter at creation time, but must never be exposed by the team
 * listing endpoint to every workspace member.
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
