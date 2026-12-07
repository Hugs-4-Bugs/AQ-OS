// ═══════════════════════════════════════════════════════════════════
// Unit Tests: Email Service (src/lib/email.ts)
// Tests SMTP configuration check, dev mode vs production, HTML escaping
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockSendMail } = vi.hoisted(() => ({ mockSendMail: vi.fn() }));
vi.mock('nodemailer', () => ({
  createTransport: vi.fn(() => ({ sendMail: mockSendMail })),
}));

describe('email-service', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  // ── isEmailServiceConfigured ──────────────────────────────────

  describe('isEmailServiceConfigured', () => {
    it('should return false when no provider is configured', async () => {
      delete process.env.RESEND_API_KEY;
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PORT;
      delete process.env.SMTP_USER;
      delete process.env.SMTP_PASSWORD;
      delete process.env.SMTP_PASS;

      // Re-import to get fresh module state
      vi.resetModules();
      const { isEmailServiceConfigured } = await import('@/lib/email');
      expect(isEmailServiceConfigured()).toBe(false);
    });

    it('should return true when SMTP is fully configured', async () => {
      process.env.SMTP_HOST = 'smtp.gmail.com';
      process.env.SMTP_PORT = '587';
      process.env.SMTP_USER = 'test@gmail.com';
      process.env.SMTP_PASSWORD = 'app-password';
      delete process.env.RESEND_API_KEY;

      vi.resetModules();
      const { isEmailServiceConfigured } = await import('@/lib/email');
      expect(isEmailServiceConfigured()).toBe(true);
    });

    it('should return true when Resend API key is set', async () => {
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PORT;
      delete process.env.SMTP_USER;
      delete process.env.SMTP_PASSWORD;
      delete process.env.SMTP_PASS;
      process.env.RESEND_API_KEY = 're_test_key';

      vi.resetModules();
      const { isEmailServiceConfigured } = await import('@/lib/email');
      expect(isEmailServiceConfigured()).toBe(true);
    });

    it('should return false when SMTP is only partially configured', async () => {
      process.env.SMTP_HOST = 'smtp.gmail.com';
      delete process.env.SMTP_PORT;
      delete process.env.SMTP_USER;
      delete process.env.SMTP_PASSWORD;
      delete process.env.SMTP_PASS;
      delete process.env.RESEND_API_KEY;

      vi.resetModules();
      const { isEmailServiceConfigured } = await import('@/lib/email');
      expect(isEmailServiceConfigured()).toBe(false);
    });
  });

  // ── sendEmail fallback chain ──────────────────────────────────

  describe('sendEmail', () => {
    it('should return error when no provider configured in production', async () => {
      // SECURITY HARDENING (Sep 2026): the Ethereal/test-inbox/console fallback
      // was deliberately REMOVED. OTP and magic links must NEVER be silently
      // delivered to a test inbox — that could leak credentials to anyone
      // reading the test-inbox. The route now returns a clear error that
      // callers must surface to the user; no 'CRITICAL' marker, no devMode.
      delete process.env.RESEND_API_KEY;
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PORT;
      delete process.env.SMTP_USER;
      delete process.env.SMTP_PASSWORD;
      delete process.env.SMTP_PASS;
      delete process.env.AUTH_DEV_MODE;
      (process.env as { NODE_ENV?: string }).NODE_ENV = 'production';

      vi.resetModules();
      const { sendEmail } = await import('@/lib/email');

      const result = await sendEmail({
        to: 'test@test.com',
        subject: 'Test',
        html: '<p>Test</p>',
        text: 'Test',
      });

      expect(result.sent).toBe(false);
      // The error message clearly identifies the missing environment
      // variables and explicitly states that no preview/test inbox fallback
      // is available (the previous 'CRITICAL' marker was removed in favor
      // of a more actionable message).
      expect(result.error).toContain('SMTP_USER and SMTP_PASSWORD');
      expect(result.error).toContain('No preview/test inbox fallback');
      // No devMode / previewUrl fields anymore (removed for security).
      expect(result.devMode).toBeUndefined();
      expect(result.previewUrl).toBeUndefined();
    });

    it('should NOT use console fallback in dev mode without providers (removed for security)', async () => {
      // SECURITY HARDENING: the console-fallback / dev-mode path was removed
      // entirely — even with AUTH_DEV_MODE=true, when no real provider is
      // configured, sendEmail returns the SAME clear error as in production.
      // This prevents OTP/magic-link credentials from being printed to stdout
      // in any environment.
      delete process.env.RESEND_API_KEY;
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PORT;
      delete process.env.SMTP_USER;
      delete process.env.SMTP_PASSWORD;
      delete process.env.SMTP_PASS;
      process.env.AUTH_DEV_MODE = 'true';
      (process.env as { NODE_ENV?: string }).NODE_ENV = 'development';

      vi.resetModules();
      const { sendEmail } = await import('@/lib/email');

      const result = await sendEmail({
        to: 'test@test.com',
        subject: 'Test',
        html: '<p>Test</p>',
        text: 'Test',
      });

      // No console fallback — same error path as production.
      expect(result.sent).toBe(false);
      expect(result.devMode).toBeUndefined();
      expect(result.error).toContain('SMTP_USER and SMTP_PASSWORD');
      expect(result.error).toContain('No preview/test inbox fallback');
    });
  });

  // ── HTML escaping in email templates ──────────────────────────

  describe('HTML escaping', () => {
    it('should escape script tags in name field', async () => {
      // Configure fake SMTP credentials; Nodemailer is mocked above so this
      // test can never open a network connection.
      process.env.SMTP_HOST = 'smtp.invalid';
      process.env.SMTP_PORT = '587';
      process.env.SMTP_USER = 'test@test.invalid';
      process.env.SMTP_PASSWORD = 'not-a-real-password';
      delete process.env.RESEND_API_KEY;
      mockSendMail.mockResolvedValue({ messageId: 'test-message-id', response: '250 OK' });

      vi.resetModules();
      const { sendVerificationEmail } = await import('@/lib/email');

      await sendVerificationEmail('test@test.invalid', '<script>alert(1)</script>', '123456');

      expect(mockSendMail).toHaveBeenCalledTimes(1);
      const mailOptions = mockSendMail.mock.calls[0][0] as { html: string };
      expect(mailOptions.html).not.toContain('<script>alert(1)</script>');
      expect(mailOptions.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    });
  });

  // ── Dev mode vs production behavior ───────────────────────────

  describe('dev mode vs production behavior', () => {
    it('should NOT return devMode field even when AUTH_DEV_MODE is set (removed for security)', async () => {
      // SECURITY HARDENING: the devMode / console-fallback path was removed
      // entirely. AUTH_DEV_MODE is no longer consulted — sendEmail behaves
      // the same in dev and production when no provider is configured.
      delete process.env.RESEND_API_KEY;
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PORT;
      delete process.env.SMTP_USER;
      delete process.env.SMTP_PASSWORD;
      delete process.env.SMTP_PASS;
      process.env.AUTH_DEV_MODE = 'true';

      vi.resetModules();
      const { sendEmail } = await import('@/lib/email');

      const result = await sendEmail({
        to: 'test@test.com',
        subject: 'Test',
        html: '<p>Test</p>',
        text: 'Test',
      });

      // No devMode field — the entire console-fallback path was removed.
      expect(result.devMode).toBeUndefined();
      expect(result.sent).toBe(false);
      expect(result.error).toContain('SMTP_USER and SMTP_PASSWORD');
    });

    it('should not return devMode in production without providers', async () => {
      // SECURITY HARDENING: same secure contract as production — no 'CRITICAL'
      // marker, no devMode field. The error message is actionable: it names
      // the exact env vars that must be set.
      delete process.env.RESEND_API_KEY;
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PORT;
      delete process.env.SMTP_USER;
      delete process.env.SMTP_PASSWORD;
      delete process.env.SMTP_PASS;
      delete process.env.AUTH_DEV_MODE;
      (process.env as { NODE_ENV?: string }).NODE_ENV = 'production';

      vi.resetModules();
      const { sendEmail } = await import('@/lib/email');

      const result = await sendEmail({
        to: 'test@test.com',
        subject: 'Test',
        html: '<p>Test</p>',
        text: 'Test',
      });

      expect(result.devMode).toBeUndefined();
      expect(result.sent).toBe(false);
      expect(result.error).toContain('SMTP_USER and SMTP_PASSWORD');
      expect(result.error).toContain('No preview/test inbox fallback');
    });
  });
});
