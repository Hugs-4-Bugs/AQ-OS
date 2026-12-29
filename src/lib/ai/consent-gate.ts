// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — AI Consent Gate (shared server/client helpers)
//
// The ai_processing consent gate in executeAICompletion() and
// enrichLead() blocks AI features when the account has not granted
// AI processing consent in Privacy Settings. That enforcement is
// correct and stays fail-closed — what was missing is a machine
// readable signal so API routes and the UI can react precisely
// instead of surfacing a generic 400/500.
//
// This module is dependency-free (no db / no react) so it can be
// imported from server routes, client components and tests.
// ═══════════════════════════════════════════════════════════════════

/**
 * Machine-readable error code returned by API routes when the request
 * was blocked because the account has not granted AI processing
 * consent (or the consent state could not be read).
 */
export const AI_CONSENT_REQUIRED_CODE = 'AI_CONSENT_REQUIRED';

/**
 * The consent purpose that gates AI features. Exposed so callers never
 * hardcode the string separately from the consent contract.
 */
export const AI_CONSENT_PURPOSE = 'ai_processing';

/**
 * Detects the consent-blocked error messages produced by
 * `src/lib/ai/ai-provider.ts` (executeAICompletion) and
 * `src/lib/lead-enrichment-service.ts` (enrichLead).
 *
 * Both the "not granted" and the "check failed" variants start with
 * the same stable prefix, which is treated as the wire contract.
 */
export function isAiConsentErrorMessage(message: string | null | undefined): boolean {
  return typeof message === 'string' && message.startsWith('AI processing consent');
}

/**
 * Grant AI processing consent for the currently authenticated account.
 * Client-side helper used by the "Grant AI consent & retry" toast
 * action so users can recover from a consent block in one click
 * instead of hunting for Privacy Settings.
 *
 * Uses the canonical consent API so state, history and audit logging
 * are all written exactly as if the user toggled it in Privacy Settings.
 */
export async function grantAiProcessingConsent(): Promise<
  { ok: true } | { ok: false; error: string }
> {
  try {
    const res = await fetch('/api/gdpr/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        purpose: AI_CONSENT_PURPOSE,
        action: 'grant',
        source: 'dashboard',
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (res.ok && data.ok) {
      return { ok: true };
    }
    return { ok: false, error: data.error || `Consent update failed (HTTP ${res.status})` };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Network error while granting consent',
    };
  }
}
