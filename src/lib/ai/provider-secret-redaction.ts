/**
 * Redact credential material from provider diagnostics before persistence,
 * logging, or returning the error to a client-facing caller.
 *
 * Provider error bodies are untrusted and may echo request headers, URL
 * query parameters, or credentials supplied by an SDK/adapter.
 */
export function sanitizeProviderDiagnostic(value: string): string {
  return value
    .replace(/Bearer\\s+[^\\s,;]+/gi, 'Bearer [REDACTED]')
    .replace(/\\b(?:sk-(?:proj-|ant-[a-z0-9]+-|or-v1-)?[a-zA-Z0-9_-]{12,}|AIza[a-zA-Z0-9_-]{20,}|gsk_[a-zA-Z0-9_-]{12,})\\b/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|token|secret)\\s*[:=]\\s*)[^\\s,;"']+/gi, '$1[REDACTED]')
    .replace(/([?&](?:api[_-]?key|token|secret)=)[^&#\\s]+/gi, '$1[REDACTED]')
    .replace(/(https?:\\/\\/)[^/@\\s:]+:[^/@\\s]+@/gi, '$1[REDACTED]@')
    .slice(0, 500);
}
