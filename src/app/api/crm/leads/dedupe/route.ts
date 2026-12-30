// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/crm/leads/dedupe (NEW-05)
// Returns duplicate lead candidates in the user's scope, keyed on
// normalized businessName + domain (website or email), with an
// explicit similarity score per pair.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { detectDuplicateLeads } from '@/lib/crm/dedupe-merge-service';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const url = new URL(request.url);
    const orgId = url.searchParams.get('orgId') ?? user.orgId;
    const { candidates, scanned } = await detectDuplicateLeads({
      userId: user.id,
      orgId,
    });
    return NextResponse.json({ candidates, scanned });
  });
}
