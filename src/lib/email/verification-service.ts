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
 * MillionVerifier adapter (the provider named in the roadmap). Uses the
 * documented single-result API. Enabled only when
 * EMAIL_VERIFICATION_PROVIDER=millionverifier and
 * MILLIONVERIFIER_API_KEY are configured. NEVER called in tests without
 * an explicit fetch mock; no live provider access happens implicitly.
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
        return { status: 'unknown', confidence: null, detail: JSON.stringify({ httpStatus: res.status }) };
      }
      const body = (await res.json()) as Record<string, unknown>;
      // Documented result codes: 1 good, 2 bad, 3 catch-all, 4 unknown, 5 disposable/typo (risky).
      const code = typeof body.result === 'number' ? body.result : null;
      const status: EmailVerificationStatus | null =
        code === 1 ? 'valid'
        : code === 2 ? 'invalid'
        : code === 3 ? 'catch_all'
        : code === 4 ? 'unknown'
        : code === 5 ? 'risky'
        : null;
      if (status === null) {
        return { status: 'unknown', confidence: null, detail: JSON.stringify({ result: body.result ?? null }) };
      }
      return {
        status,
        confidence: typeof body.confidence === 'number' ? body.confidence : null,
        detail: JSON.stringify({ result: code }),
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

/** Resolve the configured adapter from environment. Fails safe: any
 *  configuration problem yields no adapter (local checks only). */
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
