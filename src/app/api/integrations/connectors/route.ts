// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Integration Connector Catalog API (NEW-08)
//
// GET /api/integrations/connectors — the PUBLIC connector catalog:
// listConnectors() metadata only (id, label, description, capabilities,
// activationRequirements). This is the documented activation-dependency
// surface for the UI — it contains no credentials, no user config and
// no adapter internals.
//
// Security: withAuth (session-authenticated like every NEW-08 route);
// the payload itself is public-safe metadata.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { listConnectors } from '@/lib/integrations/connector-registry';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return withAuth(request, async () => {
    try {
      return NextResponse.json({ connectors: listConnectors() });
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Failed to load connector catalog' },
        { status: 500 }
      );
    }
  });
}
