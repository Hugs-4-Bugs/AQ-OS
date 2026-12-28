import { describe, expect, it } from 'vitest';
import { sanitizeProviderDiagnostic } from '@/lib/ai/provider-secret-redaction';

describe('sanitizeProviderDiagnostic', () => {
  it('redacts provider key formats and bearer credentials', () => {
    const openAiKey = ['sk-proj', '012345678901234567890123'].join('-');
    const anthropicKey = ['sk-ant-api03', '012345678901234567890123'].join('-');
    const geminiKey = ['AIza', '0123456789012345678901234567890'].join('');
    const deepSeekKey = ['sk', '012345678901234567890123'].join('-');
    const bearerToken = ['eyJhbGciOiJIUzI1NiJ9', 'secret', 'signature'].join('.');
    const bearer = ['Authorization:', 'Bearer', bearerToken].join(' ');
    const raw = [
      `OpenAI ${openAiKey}`,
      `Anthropic ${anthropicKey}`,
      `Gemini ${geminiKey}`,
      `DeepSeek ${deepSeekKey}`,
      bearer,
    ].join(' | ');

    const safe = sanitizeProviderDiagnostic(raw);
    expect(safe).not.toContain(openAiKey);
    expect(safe).not.toContain(anthropicKey);
    expect(safe).not.toContain(geminiKey);
    expect(safe).not.toContain(['Bearer', bearerToken].join(' '));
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
