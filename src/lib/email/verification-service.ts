// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Email Verification Service (NEW-02)
//
// Server-side email verification with a configurable provider adapter:
//   1. Syntax validation (RFC-lite, normalizing local part + domain).
//   2. MX/DNS check for the domain (Node dns.promises; mockable).
//   3. Optional provider adapter (default: none). When configured
//      (EMAIL_VERIFICATION_PROVIDER + provider credentials), the
//      adapter classifies valid / invalid / risky / catch_all with a
//      confidence score. Provider failures NEVER crash the caller —
//      they degrade to `unknown` with source `provider_error` (recorded,
//      never silently swallowed).
//   4. Persistence with a freshness window and stale reverification
//      (cache hits are honest: source = 'cache', checkedAt preserved).
//
// HONESTY CONTRACT (NEW-02 requirements):
//   - Without a provider adapter, results are syntax+MX only and the
//     persisted status is `unknown` (never "valid") — local checks do
//     not prove deliverability.
//   - We never claim guaranteed inbox placement.
//
// No secrets are logged or persisted. Provider payloads are reduced to
// a small JSON summary (codes + confidence) before storage.
// ═══════════════════════════════════════════════════════════════════

import { promises as dns } from 'dns';
import { db } from '@/lib/db';
import { recordProviderUsage, usageRequestId } from '@/lib/lead-discovery/provider-usage';

// ── MillionVerifier result classification (#191 / #223) ─────────────
//
// Verified against the documented AND live v3 API contract
// (https://api.millionverifier.com/api/v3/?api=…&email=…):
//   - `result` (STRING) is the authoritative field name
//     ("ok" | "catch_all" | "unknown" | "error" | "disposable" | "invalid")
//   - `resultcode` (NUMBER) cross-check: 1 ok, 2 catch_all, 3 unknown,
//     4 error, 5 disposable, 6 invalid
//   - `quality`, `subresult`, `free`, `role`, `didyoumean`, `credits`,
//     `error`, `livemode` are supplementary fields.
//
// Status mapping (product statuses):
//   ok        → valid
//   catch_all → catch_all
//   unknown   → unknown
//   error     → unknown + provider_error detail (the provider FAILED to
//               verify — it is NOT a verdict on the address; we must
//               never classify an address from a provider "error")
//   disposable→ risky (deliverable but disposable-domain risk)
//   invalid   → invalid

export type MillionVerifierResultName =
  | 'ok'
  | 'catch_all'
  | 'unknown'
  | 'error'
  | 'disposable'
  | 'invalid';

export interface MillionVerifierClassification {
  status: EmailVerificationStatus;
  /** Provider-reported error (verification did NOT happen) — surfaced so callers never mistake a provider failure for a verdict. */
  providerError: string | null;
  confidence: number | null;
  summary: Record<string, unknown>;
}

const MV_RESULTCODE_MAP: Record<number, MillionVerifierResultName> = {
  1: 'ok',
  2: 'catch_all',
  3: 'unknown',
  4: 'error',
  5: 'disposable',
  6: 'invalid',
};

/**
 * Normalize a MillionVerifier API payload into the product's five
 * verification statuses. Prefer the `result` string; fall back to the
 * documented resultcode. A provider "error" result is returned as an
 * honest providerError (never as a status verdict).
 */
export function mapMillionVerifierResult(payload: Record<string, unknown>): MillionVerifierClassification {
  const resultString = typeof payload.result === 'string' ? payload.result.trim().toLowerCase() : '';
  const resultCode = typeof payload.resultcode === 'number' ? payload.resultcode : null;
  const providerErrorField = typeof payload.error === 'string' ? payload.error.trim() : '';

  let name: MillionVerifierResultName | null =
    ['ok', 'catch_all', 'unknown', 'error', 'disposable', 'invalid'].includes(resultString)
      ? (resultString as MillionVerifierResultName)
      : null;
  if (name === null && resultCode !== null && MV_RESULTCODE_MAP[resultCode]) {
    name = MV_RESULTCODE_MAP[resultCode];
  }

  const confidence = typeof payload.confidence === 'number' ? payload.confidence : null;
  const summary: Record<string, unknown> = {
    result: name,
    resultcode: resultCode,
  };
  if (typeof payload.subresult === 'string' && payload.subresult) summary.subresult = payload.subresult;
  if (typeof payload.quality === 'string' && payload.quality) summary.quality = payload.quality;
  if (typeof payload.free === 'boolean') summary.free = payload.free;
  if (typeof payload.role === 'boolean') summary.role = payload.role;
  if (typeof payload.didyoumean === 'string' && payload.didyoumean) summary.didyoumean = payload.didyoumean;
  if (typeof payload.credits === 'number') summary.credits = payload.credits;
  if (typeof payload.livemode === 'boolean') summary.livemode = payload.livemode;

  // Provider-level failure: HTTP error already handled by the caller;
  // here a non-empty `error` field or an "error" result means the
  // verification itself failed — never a verdict on the address.
  if (name === 'error' || providerErrorField) {
    return {
      status: 'unknown',
      providerError: providerErrorField || `provider error result${resultCode !== null ? ` (code ${resultCode})` : ''}`,
      confidence: null,
      summary,
    };
  }

  if (name === null) {
    // Unrecognized payload — record honestly, never guess a verdict.
    return {
      status: 'unknown',
      providerError: 'unrecognized provider payload',
      confidence: null,
      summary,
    };
  }

  const status: EmailVerificationStatus =
    name === 'ok' ? 'valid'
    : name === 'catch_all' ? 'catch_all'
    : name === 'unknown' ? 'unknown'
    : name === 'disposable' ? 'risky'
    : 'invalid';

  return { status, providerError: null, confidence, summary };
}

// ── Types ───────────────────────────────────────────────────────────

export type EmailVerificationStatus =
  | 'valid'
  | 'invalid'
  | 'risky'
  | 'unknown'
  | 'catch_all';

export type EmailVerificationSource =
  | 'syntax'
  | 'mx'
  | 'provider'
  | 'cache'
  | 'provider_error';

export interface EmailVerificationResult {
  email: string;
  status: EmailVerificationStatus;
  provider: string;
  source: EmailVerificationSource;
  confidence: number | null;
  detail: string | null;
  checkedAt: Date;
  expiresAt: Date | null;
  /** True when the result was served from a fresh persisted row. */
  cached: boolean;
}

export interface ProviderAdapterResult {
  status: EmailVerificationStatus;
  confidence: number | null;
  /** Small serializable summary (no credentials, no raw bodies). */
  detail?: string;
}

export interface EmailVerificationProviderAdapter {
  id: string;
  verify(email: string): Promise<ProviderAdapterResult>;
}

// ── Configuration ────────────────────────────────────────────────────

export const VERIFICATION_FRESHNESS_HOURS = 24 * 7; // 1 week

/** RFC-lite syntax check. Deliberately conservative: accepts what the
 *  product already accepts, rejects clearly malformed addresses. */
export function isValidEmailSyntax(email: string): boolean {
  if (typeof email !== 'string') return false;
  const normalized = email.trim().toLowerCase();
  if (normalized.length < 6 || normalized.length > 254) return false;
  const at = normalized.lastIndexOf('@');
  if (at < 1 || at === normalized.length - 1) return false;
  const local = normalized.slice(0, at);
  const domain = normalized.slice(at + 1);
  if (local.length > 64 || domain.length > 253) return false;
  if (!/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local)) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) return false;
  return true;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

// ── Provider adapters ───────────────────────────────────────────────

/**
 * MillionVerifier adapter (the provider named in the roadmap, #191/#223).
 * Uses the documented single-result API v3:
 *   GET https://api.millionverifier.com/api/v3/?api=KEY&email=EMAIL
 * Enabled only when EMAIL_VERIFICATION_PROVIDER=millionverifier and
 * MILLIONVERIFIER_API_KEY are configured. NEVER called in tests without
 * an explicit fetch mock; no live provider access happens implicitly.
 * Rate limit: 160 requests/second (documented) — far above our usage.
 */
class MillionVerifierAdapter implements EmailVerificationProviderAdapter {
  readonly id = 'millionverifier';
  constructor(private readonly apiKey: string) {}

  async verify(email: string): Promise<ProviderAdapterResult> {
    const url =
      `https://api.millionverifier.com/api/v3/?api=${encodeURIComponent(this.apiKey)}` +
      `&email=${encodeURIComponent(email)}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) {
        // Network/HTTP failure → unknown, recorded (never crash, never "valid").
        const bodyText = await res.text().catch(() => '');
        return {
          status: 'unknown',
          confidence: null,
          detail: JSON.stringify({ httpStatus: res.status, error: bodyText.slice(0, 120) || null }),
        };
      }
      const body = (await res.json()) as Record<string, unknown>;
      const classification = mapMillionVerifierResult(body);
      return {
        status: classification.status,
        confidence: classification.confidence,
        detail: JSON.stringify(classification.providerError
          ? { ...classification.summary, provider_error: classification.providerError }
          : classification.summary),
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

/** Resolve the configured adapter from environment. Fails safe: any
 *  configuration problem yields no adapter (local checks only).
 *
 *  Phase 2 (#151): callers that know the caller's workspace should use
 *  resolveVerificationAdapterForCaller() instead — it routes the key
 *  through the central provider-credential control plane (workspace
 *  BYOK first, then the platform env credential). */
export function resolveVerificationProvider(): EmailVerificationProviderAdapter | null {
  const provider = (process.env.EMAIL_VERIFICATION_PROVIDER || 'none').trim().toLowerCase();
  if (provider === 'none' || provider === '') return null;
  if (provider === 'millionverifier') {
    const key = process.env.MILLIONVERIFIER_API_KEY;
    if (!key) return null; // configured but uncredentialed → local checks only
    return new MillionVerifierAdapter(key);
  }
  return null;
}

/**
 * Central Phase 2 resolution (#151): resolve the verification adapter
 * through the workspace credential control plane. Workspace BYOK
 * (WorkspaceProviderCredential) takes precedence; an INVALID saved
 * workspace credential fails CLOSED (no platform fallback); with no
 * workspace row the platform env credential applies as before.
 * Async — routes call this and pass the result via `adapter`.
 */
export async function resolveVerificationAdapterForCaller(
  orgId?: string | null,
): Promise<EmailVerificationProviderAdapter | null> {
  const provider = (process.env.EMAIL_VERIFICATION_PROVIDER || 'none').trim().toLowerCase();
  if (provider !== 'millionverifier') return resolveVerificationProvider();
  const { resolveProviderCredential } = await import('@/lib/integrations/provider-credentials');
  const resolved = await resolveProviderCredential({ provider: 'millionverifier', orgId });
  if (!resolved.apiKey) return null;
  return new MillionVerifierAdapter(resolved.apiKey);
}

// ── MX check ────────────────────────────────────────────────────────

/** Resolvable seam for tests. */
export const mxLookup: (domain: string) => Promise<{ exchange: string; priority: number }[]> =
  async (domain) => dns.resolveMx(domain);

const MX_TIMEOUT_MS = 5_000;

/** Bounded MX lookup: a hung resolver must never stall a send path. */
async function mxLookupBounded(domain: string): Promise<{ exchange: string; priority: number }[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      mxLookup(domain),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('mx lookup timed out')), MX_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── Core verification ───────────────────────────────────────────────

export interface VerifyEmailOptions {
  email: string;
  /** Bypass the freshness cache and re-verify now. */
  force?: boolean;
  /** Override the configured adapter (tests inject fakes here). */
  adapter?: EmailVerificationProviderAdapter | null;
  /** Freshness window override (hours). */
  freshnessHours?: number;
  /** Usage-attribution context (#191): recorded with the usage event. */
  userId?: string | null;
  orgId?: string | null;
}

export async function verifyEmailAddress(options: VerifyEmailOptions): Promise<EmailVerificationResult> {
  const email = normalizeEmail(options.email);
  const freshnessHours = options.freshnessHours ?? VERIFICATION_FRESHNESS_HOURS;

  if (!isValidEmailSyntax(email)) {
    return {
      email,
      status: 'invalid',
      provider: 'none',
      source: 'syntax',
      confidence: 1,
      detail: JSON.stringify({ reason: 'syntax' }),
      checkedAt: new Date(),
      expiresAt: null, // syntax facts do not go stale
      cached: false,
    };
  }

  const adapter = options.adapter !== undefined ? options.adapter : resolveVerificationProvider();

  // ── Fresh cache hit? (explicit provider verdicts only; local-only
  //    results are cheap enough to recompute and stay fresher) ───────
  if (!options.force) {
    const existing = await db.emailVerification.findUnique({ where: { email } });
    if (
      existing &&
      existing.provider !== 'none' &&
      existing.status !== 'unknown' &&
      (existing.expiresAt === null || existing.expiresAt.getTime() > Date.now())
    ) {
      return {
        email,
        status: existing.status as EmailVerificationStatus,
        provider: existing.provider,
        source: 'cache',
        confidence: existing.confidence,
        detail: existing.detail,
        checkedAt: existing.checkedAt,
        expiresAt: existing.expiresAt,
        cached: true,
      };
    }
  }

  // ── MX / DNS check ────────────────────────────────────────────────
  const domain = email.slice(email.lastIndexOf('@') + 1);
  let mxOk = true;
  let mxError: string | null = null;
  try {
    const records = await mxLookupBounded(domain);
    if (!records || records.length === 0) {
      mxOk = false;
    }
  } catch (err) {
    // DNS failure (timeout, SERVFAIL, offline) — do NOT classify invalid.
    mxOk = false;
    mxError = err instanceof Error ? err.message : 'mx lookup failed';
  }

  let result: EmailVerificationResult;
  if (!mxOk) {
    // Distinguish "definitely no mail server" (NXDOMAIN-style) from a DNS
    // outage. resolveMx throws ENODATA/ENOTFOUND when the domain has no
    // MX and no address record; network errors (ETIMEDOUT, EAI_AGAIN)
    // mean we cannot know.
    const definitelyNoMx = /ENODATA|ENOTFOUND|NXDOMAIN/i.test(mxError || '');
    if (definitelyNoMx) {
      result = {
        email,
        status: 'invalid',
        provider: 'none',
        source: 'mx',
        confidence: 0.9,
        detail: JSON.stringify({ reason: 'no_mx' }),
        checkedAt: new Date(),
        expiresAt: null,
        cached: false,
      };
    } else {
      result = {
        email,
        status: 'unknown',
        provider: 'none',
        source: 'mx',
        confidence: null,
        detail: JSON.stringify({ reason: 'dns_unavailable' }),
        checkedAt: new Date(),
        expiresAt: new Date(Date.now() + 1 * 60 * 60 * 1000), // retry in 1h
        cached: false,
      };
    }
  } else if (adapter) {
    // ── Provider adapter classification ─────────────────────────────
    try {
      const providerResult = await adapter.verify(email);
      // Provider call happened → account usage (1 credit per single
      // verification; MV bills per verified email, not per HTTP call).
      // Insufficient-credit detection: MV signals it through the error
      // field/HTTP status — surfaced in `detail`, never as a verdict.
      void recordProviderUsage({
        requestId: usageRequestId('millionverifier', 'single_verify', email),
        userId: options.userId ?? null,
        orgId: options.orgId ?? null,
        provider: 'millionverifier',
        operation: 'single_verify',
        units: 1,
        creditCost: 1,
        success: providerResult.status !== 'unknown' || !(providerResult.detail ?? '').includes('provider_error'),
        detail: { status: providerResult.status },
      });
      result = {
        email,
        status: providerResult.status,
        provider: adapter.id,
        source: 'provider',
        confidence: providerResult.confidence,
        detail: providerResult.detail ?? null,
        checkedAt: new Date(),
        expiresAt: new Date(Date.now() + freshnessHours * 60 * 60 * 1000),
        cached: false,
      };
    } catch (err) {
      // Safe provider failure: record it, degrade to unknown, never crash.
      void recordProviderUsage({
        requestId: usageRequestId('millionverifier', 'single_verify', email, 'error'),
        userId: options.userId ?? null,
        orgId: options.orgId ?? null,
        provider: 'millionverifier',
        operation: 'single_verify',
        units: 0,
        creditCost: 0,
        success: false,
        detail: { error: 'adapter_threw' },
      });
      result = {
        email,
        status: 'unknown',
        provider: adapter.id,
        source: 'provider_error',
        confidence: null,
        detail: JSON.stringify({ error: err instanceof Error ? err.message.slice(0, 120) : 'unknown' }),
        checkedAt: new Date(),
        expiresAt: new Date(Date.now() + 1 * 60 * 60 * 1000),
        cached: false,
      };
    }
  } else {
    // ── Local checks only: honest `unknown` (NOT valid) ──────────────
    result = {
      email,
      status: 'unknown',
      provider: 'none',
      source: 'mx',
      confidence: null,
      detail: JSON.stringify({ reason: 'syntax_and_mx_only', note: 'no verification provider configured' }),
      checkedAt: new Date(),
      expiresAt: new Date(Date.now() + freshnessHours * 60 * 60 * 1000),
      cached: false,
    };
  }

  // ── Persist (upsert on the email key) ─────────────────────────────
  const persist = {
    email,
    status: result.status,
    provider: result.provider,
    source: result.source,
    confidence: result.confidence,
    detail: result.detail,
    checkedAt: result.checkedAt,
    expiresAt: result.expiresAt,
  };
  try {
    const saved = await db.emailVerification.upsert({
      where: { email },
      create: persist,
      update: persist,
    });
    return { ...result, checkedAt: saved.checkedAt ?? result.checkedAt };
  } catch {
    // Persistence failure must not block the send path with a crash —
    // return the in-memory result (recorded source kept honest).
    return result;
  }
}
