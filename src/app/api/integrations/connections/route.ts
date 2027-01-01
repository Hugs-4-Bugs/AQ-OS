// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Integration Connections API (NEW-08)
//
// GET  /api/integrations/connections — list the user's connections.
// POST /api/integrations/connections — create a draft connection.
//
// Security: withAuth session auth; every operation is userId-scoped.
// Responses never include decrypted credentials (presence only).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { createConnection, listConnections } from '@/lib/integrations/connection-service';
import type { ConflictPolicy, SyncDirectionOption } from '@/lib/integrations/connection-service';
import type { FieldMapping } from '@/lib/integrations/field-mapping-service';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const orgId = new URL(request.url).searchParams.get('orgId');
      const connections = await listConnections({ userId: user.id, orgId });
      return NextResponse.json({ connections });
    } catch (error) {
      // Never expose raw Prisma error text (it can contain absolute paths and
      // internal query traces). Surface only the safe, useful part: the
      // missing table/column name for schema-drift diagnostics.
      let message = 'Failed to list integration connections';
      const prismaMessage = error instanceof Error ? error.message : '';
      const drift = prismaMessage.match(
        /The (?:table|column) `([^`]+)` does not exist in the current database\./
      );
      if (drift) {
        message = `Database schema is missing the ${drift[1]} required by the integrations feature. Run the application database migration/reconciliation before retrying.`;
      }
      console.error('[api/integrations/connections] list error:', error);
      return NextResponse.json({ error: message }, { status: 500 });
    }
  });
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const connectorId = body.connectorId;
    if (typeof connectorId !== 'string' || !connectorId) {
      return NextResponse.json({ error: 'connectorId is required' }, { status: 400 });
    }
    if (!body.config || typeof body.config !== 'object' || Array.isArray(body.config)) {
      return NextResponse.json({ error: 'config must be a JSON object' }, { status: 400 });
    }
    const credentials =
      body.credentials && typeof body.credentials === 'object' && !Array.isArray(body.credentials)
        ? (body.credentials as Record<string, unknown>)
        : undefined;
    if (
      credentials &&
      Object.values(credentials).some((value) => typeof value !== 'string' || value === '')
    ) {
      return NextResponse.json({ error: 'credentials values must be non-empty strings' }, { status: 400 });
    }
    const fieldMappings = body.fieldMappings;
    if (fieldMappings !== undefined && !Array.isArray(fieldMappings)) {
      return NextResponse.json({ error: 'fieldMappings must be an array' }, { status: 400 });
    }

    try {
      const connection = await createConnection({
        userId: user.id,
        orgId: typeof body.orgId === 'string' ? body.orgId : null,
        connectorId,
        name: body.name as string,
        config: body.config as Record<string, unknown>,
        credentials: credentials as Record<string, string> | undefined,
        fieldMappings: (fieldMappings as FieldMapping[]) ?? [],
        conflictPolicy: body.conflictPolicy as ConflictPolicy | undefined,
        syncDirection: body.syncDirection as SyncDirectionOption | undefined,
        createdBy: user.id,
      });
      return NextResponse.json({ connection }, { status: 201 });
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Failed to create integration connection' },
        { status: 400 }
      );
    }
  });
}
