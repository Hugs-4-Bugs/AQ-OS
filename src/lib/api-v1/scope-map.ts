// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Public API v1 — Route → Scope Map (NEW-07)
//
// Maps every /api/v1 route to the ApiKeyScope required to call it.
// Scopes reuse the existing API_KEY_SCOPES catalog from
// src/lib/api-key-service.ts (leads.read / leads.write / ...).
//
// Read-only pipeline resources (meetings, deals, workspace) share the
// 'leads.read' scope: they are lead-pipeline child resources and there
// is no separate meetings.read/deals.read scope in the catalog.
// Creating leads requires 'leads.write'. Everything else in v1 is
// read-only today — mutations stay on the session-authenticated app.
// ═══════════════════════════════════════════════════════════════════

import type { ApiKeyScope } from '@/lib/api-key-service';

export type ScopeMapEntry = {
  method: string;
  /** Route pattern with ':id' placeholders for dynamic segments. */
  pattern: string;
  scope: ApiKeyScope;
};

const V1_SCOPE_MAP: ScopeMapEntry[] = [
  { method: 'GET', pattern: '/api/v1/leads', scope: 'leads.read' },
  { method: 'POST', pattern: '/api/v1/leads', scope: 'leads.write' },
  { method: 'GET', pattern: '/api/v1/leads/:id', scope: 'leads.read' },
  { method: 'GET', pattern: '/api/v1/leads/:id/activities', scope: 'leads.read' },
  { method: 'GET', pattern: '/api/v1/meetings', scope: 'leads.read' },
  { method: 'GET', pattern: '/api/v1/meetings/:id', scope: 'leads.read' },
  { method: 'GET', pattern: '/api/v1/deals', scope: 'leads.read' },
  { method: 'GET', pattern: '/api/v1/deals/:id', scope: 'leads.read' },
  { method: 'GET', pattern: '/api/v1/workspace', scope: 'leads.read' },
  // MCP server is read-only tooling over the same lead data.
  { method: 'POST', pattern: '/api/mcp', scope: 'leads.read' },
];

/** Compile ":param" pattern segments into a segment-count matcher. */
function patternMatches(pattern: string, segments: string[]): boolean {
  const patternSegments = pattern.split('/').filter(Boolean);
  if (patternSegments.length !== segments.length) return false;
  return patternSegments.every((seg, i) => seg.startsWith(':') || seg === segments[i]);
}

/**
 * Resolve the required ApiKeyScope for a method + pathname.
 * Returns null when the path is not a v1/MCP route (no scope enforced
 * by this map — the caller decides what to do).
 */
export function getRequiredScope(pathname: string, method: string): ApiKeyScope | null {
  const segments = pathname.split('/').filter(Boolean);
  for (const entry of V1_SCOPE_MAP) {
    if (entry.method !== method.toUpperCase()) continue;
    if (patternMatches(entry.pattern, segments)) return entry.scope;
  }
  return null;
}
