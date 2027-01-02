// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Integration Connection Test API (NEW-08)
//
// POST /api/integrations/connections/[id]/test
//   Runs the connector's testConnection against the external system and
//   records an honest lastHealth result. draft → testing on first test.
//
// The platform transport is created HERE (createGlobalFetchTransport
// adapting the global fetch) and explicitly injected into the service —
// the single documented network injection point. Unit tests never hit
// this route's transport; they inject fakes at the service layer.
//
// Security: withAuth; userId-scoped. The result NEVER claims success
// when the transport or endpoint errors.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { testConnection } from '@/lib/integrations/connection-service';
import { createGlobalFetchTransport } from '@/lib/integrations/connector-registry';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  return withAuth(request, async (user) => {
    try {
      const { id } = await params;
      const result = await testConnection({
        connectionId: id,
        userId: user.id,
        transport: createGlobalFetchTransport(),
      });
      return NextResponse.json({
        ok: result.ok,
        detail: result.detail,
        status: result.status,
        connection: result.connection,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Connection test failed';
      const notFound = message.includes('not found');
      return NextResponse.json(
        { ok: false, detail: message, error: message },
        { status: notFound ? 404 : 400 }
      );
    }
  });
}
