import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sendEmailMock, getAppUrlMock } = vi.hoisted(() => ({
  sendEmailMock: vi.fn(),
  getAppUrlMock: vi.fn(),
}));

vi.mock('@/lib/email', () => ({ sendEmail: sendEmailMock }));
vi.mock('@/lib/app-url', () => ({ getAppUrl: getAppUrlMock }));

import { sendWorkspaceInvitationEmail } from '@/lib/workspace-invitation-email';

describe('workspace invitation email delivery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAppUrlMock.mockReturnValue('https://app.example.test');
    sendEmailMock.mockResolvedValue({ sent: true, messageId: 'provider-message-1', provider: 'smtp' });
  });

  it('sends the bearer link only to the invited recipient via the configured email service', async () => {
    const result = await sendWorkspaceInvitationEmail({
      to: 'recipient@example.test',
      token: 'opaque-invitation-token',
      organizationName: 'Acme',
      inviterName: 'Workspace Admin',
      role: 'member',
    });

    expect(result.sent).toBe(true);
    expect(sendEmailMock).toHaveBeenCalledOnce();
    const payload = sendEmailMock.mock.calls[0][0];
    expect(payload.to).toBe('recipient@example.test');
    expect(payload.text).toContain('https://app.example.test/invite/accept?token=opaque-invitation-token');
    expect(payload.html).toContain('https://app.example.test/invite/accept?token=opaque-invitation-token');
    expect(payload.subject).toContain('Acme');
  });

  it('escapes untrusted organization and inviter names in HTML', async () => {
    await sendWorkspaceInvitationEmail({
      to: 'recipient@example.test',
      token: 'opaque-token',
      organizationName: '<img src=x onerror=alert(1)>',
      inviterName: '<script>alert(1)</script>',
      role: 'member',
    });

    const payload = sendEmailMock.mock.calls[0][0];
    expect(payload.html).not.toContain('<script>');
    expect(payload.html).not.toContain('<img');
    expect(payload.html).toContain('&lt;script&gt;');
    expect(payload.html).toContain('&lt;img');
  });

  it('propagates a provider delivery failure without claiming success', async () => {
    sendEmailMock.mockResolvedValue({ sent: false, error: 'No real provider configured' });

    const result = await sendWorkspaceInvitationEmail({
      to: 'recipient@example.test',
      token: 'opaque-token',
      organizationName: 'Acme',
      inviterName: 'Admin',
      role: 'member',
    });

    expect(result.sent).toBe(false);
    expect(result.error).toBe('No real provider configured');
  });
});
