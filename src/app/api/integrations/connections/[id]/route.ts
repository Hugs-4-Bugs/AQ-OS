// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Integration Connection Detail API (NEW-08)
//
// GET    /api/integrations/connections/[id] — connection + lastHealth +
//        recent sync runs + pending conflict count.
// PATCH  /api/integrations/connections/[id] — update name/config/
//        mappings/policy/direction (NOT credentials).
// DELETE /api/integrations/connections/[id] — disconnect (revokes
//        credentials) then delete. Audited.
//
// Security: withAuth; all operations userId-scoped.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { withAuth } from '@/lib/auth-middleware';
import {
  activateConnection,
  deleteConnection,
  disconnectConnection,
  getConnection,
  pauseConnection,
  resumeConnection,
  updateConnection,
} from '@/lib/integrations/connection-service';
import type { ConflictPolicy, SyncDirectionOption } from '@/lib/integrations/connection-service';
import type { FieldMapping } from '@/lib/integrations/field-mapping-service';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  return withAuth(request, async (user) => {
    try {
      const { id } = await params;
      const connection = await getConnection({ connectionId: id, userId: user.id });
      const [runs, pendingConflicts] = await Promise.all([
        db.syncRun.findMany({
          where: { connectionId: id },
          orderBy: { startedAt: 'desc' },
          take: 10,
        }),
        db.syncConflict.count({ where: { connectionId: id, status: 'pending' } }),
      ]);
      return NextResponse.json({ connection, recentRuns: runs, pendingConflicts });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load integration connection';
      const notFound = message.includes('not found');
      return NextResponse.json({ error: message }, { status: notFound ? 404 : 500 });
    }
  });
}

/**
 * PATCH supports two modes:
 *   1. Lifecycle action: { action: 'activate' | 'pause' | 'resume' | 'disconnect' }
 *      (activation requires a passing test — enforced by the service).
 *   2. Field updates: { name?, config?, fieldMappings?, conflictPolicy?,
 *      syncDirection? } — credentials are deliberately NOT updatable.
 */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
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
    if (body.credentials !== undefined) {
      return NextResponse.json(
        { error: 'Credentials cannot be updated — disconnect and recreate the connection instead.' },
        { status: 400 }
      );
    }

    try {
      const { id } = await params;
      if (typeof body.action === 'string') {
        const lifecycle = { connectionId: id, userId: user.id };
        let connection;
        if (body.action === 'activate') connection = await activateConnection(lifecycle);
        else if (body.action === 'pause') connection = await pauseConnection(lifecycle);
        else if (body.action === 'resume') connection = await resumeConnection(lifecycle);
        else if (body.action === 'disconnect') connection = await disconnectConnection(lifecycle);
        else {
          return NextResponse.json(
            { error: 'action must be one of: activate, pause, resume, disconnect' },
            { status: 400 }
          );
        }
        return NextResponse.json({ connection });
      }

      const connection = await updateConnection({
        connectionId: id,
        userId: user.id,
        name: body.name as string | undefined,
        config: body.config as Record<string, unknown> | undefined,
        fieldMappings: body.fieldMappings as FieldMapping[] | undefined,
        conflictPolicy: body.conflictPolicy as ConflictPolicy | undefined,
        syncDirection: body.syncDirection as SyncDirectionOption | undefined,
      });
      return NextResponse.json({ connection });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to update integration connection';
      const notFound = message.includes('not found');
      return NextResponse.json({ error: message }, { status: notFound ? 404 : 400 });
    }
  });
}

export async function DELETE(request: NextRequest, { params }: RouteParams) {
  return withAuth(request, async (user) => {
    try {
      const { id } = await params;
      await deleteConnection({ connectionId: id, userId: user.id });
      return NextResponse.json({ deleted: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to delete integration connection';
      const notFound = message.includes('not found');
      return NextResponse.json({ error: message }, { status: notFound ? 404 : 400 });
    }
  });
}
