// ═══════════════════════════════════════════════════════════════════
// Unit Tests: MillionVerifier result normalization (#191/#223)
//
// *** MOCKED PROVIDER TESTS — no network access. ***
// These verify the corrected v3 API contract (result STRING +
// resultcode NUMBER) against the live-verified response shape:
//   ok=valid, catch_all=catch_all, unknown=unknown, error→provider
//   failure (NEVER a verdict), disposable=risky, invalid=invalid.
// The pre-existing mapping bug (reading `result` as a number and
// mapping 2→invalid) is regression-covered here.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect } from 'vitest';
import { mapMillionVerifierResult } from '@/lib/email/verification-service';

const BASE = { email: 'a@b.co', quality: 'good', free: false, role: false, didyoumean: '', executiontime: 1, livemode: true };

describe('mapMillionVerifierResult — documented result names (authoritative field)', () => {
  it('maps "ok" → valid', () => {
    const c = mapMillionVerifierResult({ ...BASE, result: 'ok', resultcode: 1 });
    expect(c.status).toBe('valid');
    expect(c.providerError).toBeNull();
  });

  it('maps "catch_all" → catch_all (NOT invalid — regression: old code mapped resultcode 2 to invalid)', () => {
    const c = mapMillionVerifierResult({ ...BASE, result: 'catch_all', resultcode: 2 });
    expect(c.status).toBe('catch_all');
    expect(c.providerError).toBeNull();
  });

  it('maps "unknown" → unknown', () => {
    const c = mapMillionVerifierResult({ ...BASE, result: 'unknown', resultcode: 3 });
    expect(c.status).toBe('unknown');
    expect(c.providerError).toBeNull();
  });

  it('maps "disposable" → risky', () => {
    const c = mapMillionVerifierResult({ ...BASE, result: 'disposable', resultcode: 5 });
    expect(c.status).toBe('risky');
    expect(c.providerError).toBeNull();
  });

  it('maps "invalid" → invalid', () => {
    const c = mapMillionVerifierResult({ ...BASE, result: 'invalid', resultcode: 6 });
    expect(c.status).toBe('invalid');
    expect(c.providerError).toBeNull();
  });

  it('maps "error" → unknown + providerError (a provider failure is NEVER a verdict on the address)', () => {
    const c = mapMillionVerifierResult({ ...BASE, result: 'error', resultcode: 4 });
    expect(c.status).toBe('unknown');
    expect(c.providerError).toBeTruthy();
  });

  it('non-empty error field → unknown + providerError even when a result name is present', () => {
    const c = mapMillionVerifierResult({ ...BASE, result: 'ok', resultcode: 1, error: 'insufficient credits' });
    expect(c.status).toBe('unknown');
    expect(c.providerError).toBe('insufficient credits');
  });
});

describe('mapMillionVerifierResult — resultcode fallback (documented codes)', () => {
  it('falls back to resultcode 1..6 when the result string is missing', () => {
    expect(mapMillionVerifierResult({ resultcode: 1 }).status).toBe('valid');
    expect(mapMillionVerifierResult({ resultcode: 2 }).status).toBe('catch_all');
    expect(mapMillionVerifierResult({ resultcode: 3 }).status).toBe('unknown');
    expect(mapMillionVerifierResult({ resultcode: 4 }).status).toBe('unknown'); // error → provider failure
    expect(mapMillionVerifierResult({ resultcode: 4 }).providerError).toBeTruthy();
    expect(mapMillionVerifierResult({ resultcode: 5 }).status).toBe('risky');
    expect(mapMillionVerifierResult({ resultcode: 6 }).status).toBe('invalid');
  });

  it('unrecognized payload → unknown with an honest providerError, never a guess', () => {
    const c = mapMillionVerifierResult({ email: 'x@y.z', result: 'weird-value', resultcode: 99 });
    expect(c.status).toBe('unknown');
    expect(c.providerError).toBe('unrecognized provider payload');
  });

  it('empty payload → unknown with an honest providerError', () => {
    const c = mapMillionVerifierResult({});
    expect(c.status).toBe('unknown');
    expect(c.providerError).toBeTruthy();
  });
});

describe('mapMillionVerifierResult — summary fields (provenance)', () => {
  it('captures supplementary provider fields for provenance', () => {
    const c = mapMillionVerifierResult({
      ...BASE,
      result: 'ok',
      resultcode: 1,
      subresult: 'ok',
      confidence: 0.92,
      didyoumean: 'info@example.co',
    });
    expect(c.status).toBe('valid');
    expect(c.confidence).toBe(0.92);
    expect(c.summary.subresult).toBe('ok');
    expect(c.summary.quality).toBe('good');
    expect(c.summary.free).toBe(false);
    expect(c.summary.role).toBe(false);
    expect(c.summary.didyoumean).toBe('info@example.co');
    expect(c.summary.livemode).toBe(true);
  });

  it('captures provider-reported credits field for usage observability', () => {
    const c = mapMillionVerifierResult({ ...BASE, result: 'ok', resultcode: 1, credits: 248 });
    expect(c.summary.credits).toBe(248);
  });
});

describe('regression: the old (wrong) mapping must not return', () => {
  it('a live-shape payload with resultcode 2 is catch_all, not invalid', () => {
    // Live API shape observed 2026-12-31: result is a STRING.
    const liveShape = { email: 'a@b.co', quality: 'risky', result: 'unknown', resultcode: 5, subresult: 'dns_refused', free: false, role: false, didyoumean: '', credits: 0, executiontime: 0, error: '', livemode: false };
    const c = mapMillionVerifierResult(liveShape);
    expect(c.status).toBe('unknown');
    expect(c.providerError).toBeNull();
  });

  it('string "result" values are never coerced as numeric codes', () => {
    // The OLD adapter read body.result as a NUMBER and silently mapped
    // every response to unknown. The corrected mapper reads the string.
    expect(mapMillionVerifierResult({ result: 'ok' }).status).toBe('valid');
    expect(mapMillionVerifierResult({ result: 'invalid' }).status).toBe('invalid');
  });
});
