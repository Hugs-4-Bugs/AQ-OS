// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Integration Sync API (NEW-08)
//
// POST /api/integrations/connections/[id]/sync — run one pull or push
//   sync. Only 'active' connections may sync (409 otherwise, with an
//   honest message — activation requires a passing test, which is the
//   human-approval boundary for external side effects).
//   Body: { direction?: 'pull' | 'push', maxRecords?: number }
// GET  /api/integrations/connections/[id]/sync — sync run history.
//
// The platform transport (global fetch adapter) is created here and
// explicitly injected — tests always inject fakes at the service layer,
// so this route never performs real network I/O in a test.
//
// Security: withAuth; userId-scoped.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { withAuth } from '@/lib/auth-middleware';
import { runSync } from '@/lib/integrations/sync-engine';
import { createGlobalFetchTransport } from '@/lib/integrations/connector-registry';
import type { SyncDirection } from '@/lib/integrations/sync-engine';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  return withAuth(request, async (user) => {
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = await request.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      // No/invalid body is fine — defaults apply.
    }

    let direction: SyncDirection | undefined;
    if (body.direction !== undefined) {
      if (body.direction !== 'pull' && body.direction !== 'push') {
        return NextResponse.json({ error: 'direction must be "pull" or "push"' }, { status: 400 });
      }
      direction = body.direction;
    }
    let maxRecords: number | undefined;
    if (body.maxRecords !== undefined) {
      if (typeof body.maxRecords !== 'number' || !Number.isInteger(body.maxRecords) || body.maxRecords < 1) {
        return NextResponse.json({ error: 'maxRecords must be a positive integer' }, { status: 400 });
      }
      maxRecords = body.maxRecords;
    }

    const { id } = await params;
    const connection = await db.integrationConnection.findFirst({
      where: { id, userId: user.id },
      select: { id: true, status: true },
    });
    if (!connection) {
      return NextResponse.json({ error: 'Integration connection not found' }, { status: 404 });
    }
    if (connection.status !== 'active') {
      return NextResponse.json(
        {
          error: `Connection must be in status "active" to run a sync (current status: "${connection.status}"). Test the connection and activate it first.`,
        },
        { status: 409 }
      );
    }

    try {
      const result = await runSync({
        connectionId: id,
        userId: user.id,
        direction,
        transport: createGlobalFetchTransport(),
        maxRecords,
      });
      const status = result.ok ? 200 : 500;
      return NextResponse.json(result, { status });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Sync failed';
      return NextResponse.json({ ok: false, error: message }, { status: 400 });
    }
  });
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  return withAuth(request, async (user) => {
    try {
      const { id } = await params;
      const connection = await db.integrationConnection.findFirst({
        where: { id, userId: user.id },
        select: { id: true },
      });
      if (!connection) {
        return NextResponse.json({ error: 'Integration connection not found' }, { status: 404 });
      }
      const runs = await db.syncRun.findMany({
        where: { connectionId: id },
        orderBy: { startedAt: 'desc' },
        take: 50,
      });
      return NextResponse.json({ runs });
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Failed to load sync run history' },
        { status: 500 }
      );
    }
  });
}
