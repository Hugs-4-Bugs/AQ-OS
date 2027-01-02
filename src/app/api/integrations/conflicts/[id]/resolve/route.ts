// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Integration Conflict Resolution API (NEW-08)
//
// POST /api/integrations/conflicts/[id]/resolve
//   Body: { resolution: 'source_wins'|'target_wins'|'manual_merge'|'skipped',
//           manualData?: Record<leadField, value> }  // required for manual_merge
//
// source_wins applies the remote snapshot (whitelisted fields only),
// target_wins keeps the local lead, manual_merge applies the supplied
// merged values. Every resolution is audited.
//
// Security: withAuth; tenant-scoped through the owning connection.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { resolveConflict } from '@/lib/integrations/conflict-service';
import type { ConflictResolution } from '@/lib/integrations/conflict-service';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function POST(request: NextRequest, { params }: RouteParams) {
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

    const resolution = body.resolution as ConflictResolution | undefined;
    const allowed: ConflictResolution[] = ['source_wins', 'target_wins', 'manual_merge', 'skipped'];
    if (!resolution || !allowed.includes(resolution)) {
      return NextResponse.json(
        { error: `resolution must be one of: ${allowed.join(', ')}` },
        { status: 400 }
      );
    }
    if (body.manualData !== undefined && (typeof body.manualData !== 'object' || Array.isArray(body.manualData))) {
      return NextResponse.json({ error: 'manualData must be an object of lead field values' }, { status: 400 });
    }

    try {
      const { id } = await params;
      const result = await resolveConflict({
        conflictId: id,
        userId: user.id,
        resolution,
        manualData: body.manualData as Record<string, unknown> | undefined,
      });
      return NextResponse.json(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to resolve sync conflict';
      const notFound = message.includes('not found');
      return NextResponse.json({ error: message }, { status: notFound ? 404 : 400 });
    }
  });
}
