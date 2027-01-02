// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/integrations/apollo/validate (#190)
//
// Explicitly validate the configured APOLLO_API_KEY against Apollo's
// documented, credit-FREE /api/v1/users/api_profile endpoint. Only
// triggered by the user's "Test connection" action — never a
// background probe. Returns only account summary fields (no secrets).
// ═══════════════════════════════════════════════════════════════════

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { validateApolloApiKey } from '@/lib/lead-discovery/apollo-people';

export async function POST(request: NextRequest) {
  return withAuth(request, async () => {
    try {
      const validation = await validateApolloApiKey();
      return NextResponse.json({ validation });
    } catch (error) {
      console.error('[API /integrations/apollo/validate] Error:', error);
      return NextResponse.json({ error: 'Validation failed' }, { status: 500 });
    }
  });
}
