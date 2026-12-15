export interface InvitationHttpError {
  status: number;
  message: string;
}

const ACCEPTANCE_ERRORS: Record<string, InvitationHttpError> = {
  INVALID_INVITATION_ROLE: { status: 409, message: 'Invitation contains an invalid workspace role' },
  INVITATION_EMAIL_MISMATCH: { status: 403, message: 'This invitation was issued to a different email address' },
  INVITATION_EMAIL_NOT_VERIFIED: { status: 403, message: 'Verify the invited email address before accepting this invitation' },
  INVITATION_ACCEPTING_USER_NOT_FOUND: { status: 401, message: 'Authenticated account not found' },
  'Invalid invitation token': { status: 404, message: 'Invitation not found' },
  'Invitation has expired': { status: 410, message: 'Invitation has expired' },
  'Invitation has already been accepted': { status: 409, message: 'Invitation has already been accepted' },
  'You already belong to an organization': { status: 409, message: 'This account already belongs to another organization' },
  'You are already a member of this organization': { status: 409, message: 'This account already has an active workspace membership' },
  'You already belong to another organization': { status: 409, message: 'This account already belongs to another organization' },
  'Invitation is no longer valid or its seat reservation was released': { status: 409, message: 'Invitation is no longer valid or its seat reservation was released' },
};

export function getInvitationAcceptanceHttpError(error: unknown): InvitationHttpError | null {
  if (!(error instanceof Error)) return null;
  return ACCEPTANCE_ERRORS[error.message] ?? null;
}
