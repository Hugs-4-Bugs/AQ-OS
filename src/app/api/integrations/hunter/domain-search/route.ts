// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/integrations/hunter/domain-search (#262)
//
// EMAIL FINDING capability (distinct from company discovery and from
// email verification): find candidate email addresses for a domain via
// the official Hunter.io Domain Search API. Requires HUNTER_API_KEY
// (free tier 25 searches/month). Results are CANDIDATES with a provider
// confidence score — the response says so explicitly; verification is
// a separate, required step before any outreach.
// ═══════════════════════════════════════════════════════════════════

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { hunterDomainSearch } from '@/lib/lead-discovery/global-source-adapters';

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const body = (await request.json().catch(() => ({}))) as { domain?: string };
      const domain = String(body.domain ?? '').trim();
      if (!domain) {
        return NextResponse.json({ error: 'domain is required' }, { status: 400 });
      }
      const result = await hunterDomainSearch(domain, { userId: user.id, orgId: user.orgId });
      if (result.error) {
        // Honest provider/configuration state — not a 500 (the action
        // itself succeeded; the provider refused or is not configured).
        const status = result.error.kind === 'not_configured' ? 400 : 502;
        return NextResponse.json({ error: result.error.message, kind: result.error.kind }, { status });
      }
      return NextResponse.json({
        domain: result.domain,
        organization: result.organization,
        emails: result.emails,
        note: 'Candidates found by Hunter with a provider confidence score. These are NOT verified deliverable addresses — run email verification before outreach.',
      });
    } catch (error) {
      console.error('[API /integrations/hunter/domain-search] Error:', error);
      return NextResponse.json({ error: 'Hunter domain search failed' }, { status: 500 });
    }
  });
}
