import { describe, expect, it } from 'vitest';
import { sanitizeProviderDiagnostic } from '@/lib/ai/provider-secret-redaction';

describe('sanitizeProviderDiagnostic', () => {
  it('redacts provider key formats and bearer credentials', () => {
    const raw = [
      'OpenAI sk-proj-012345678901234567890123',
      'Anthropic sk-ant-api03-012345678901234567890123',
      'Gemini AIza0123456789012345678901234567890',
      'DeepSeek sk-012345678901234567890123',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret.signature',
    ].join(' | ');

    const safe = sanitizeProviderDiagnostic(raw);
    expect(safe).not.toContain('sk-proj-012345678901234567890123');
    expect(safe).not.toContain('sk-ant-api03-012345678901234567890123');
    expect(safe).not.toContain('AIza0123456789012345678901234567890');
    expect(safe).not.toContain('Bearer eyJhbGciOiJIUzI1NiJ9.secret.signature');
    expect(safe).toContain('[REDACTED]');
  });

  it('redacts sensitive key/value fields and URL credentials', () => {
    const raw = 'api_key=private-value https://alice:password@example.test/api?token=secret-value';
    const safe = sanitizeProviderDiagnostic(raw);
    expect(safe).not.toContain('private-value');
    expect(safe).not.toContain('alice:password');
    expect(safe).not.toContain('secret-value');
  });

  it('caps diagnostics at 500 characters', () => {
    expect(sanitizeProviderDiagnostic('x'.repeat(900))).toHaveLength(500);
  });
});
