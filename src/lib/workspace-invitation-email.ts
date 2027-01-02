import { sendEmail, type EmailResult } from '@/lib/email';
import { getAppUrl } from '@/lib/app-url';

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character] ?? character);
}

export async function sendWorkspaceInvitationEmail(params: {
  to: string;
  token: string;
  organizationName: string;
  inviterName: string;
  role: string;
}): Promise<EmailResult> {
  const acceptUrl = new URL('/invite/accept', getAppUrl());
  acceptUrl.searchParams.set('token', params.token);
  const safeOrganization = escapeHtml(params.organizationName);
  const safeInviter = escapeHtml(params.inviterName);
  const safeRole = escapeHtml(params.role);
  const href = escapeHtml(acceptUrl.toString());
  const subject = `Invitation to join ${params.organizationName} on AcquisitionOS`;
  const text = `${params.inviterName} invited you to join ${params.organizationName} on AcquisitionOS as ${params.role}. Accept your invitation: ${acceptUrl.toString()} This invitation expires in 7 days. If you were not expecting this invitation, you can ignore this email.`;
  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#1e293b;line-height:1.6"><h1>AcquisitionOS</h1><p>${safeInviter} invited you to join <strong>${safeOrganization}</strong> as ${safeRole}.</p><p><a href="${href}" style="display:inline-block;padding:12px 20px;background:#0d9488;color:#fff;text-decoration:none;border-radius:6px">Accept invitation</a></p><p>This invitation expires in 7 days. If you were not expecting it, you can ignore this email.</p></body></html>`;
  return sendEmail({ to: params.to, subject, html, text });
}
