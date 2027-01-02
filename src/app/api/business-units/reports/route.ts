// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/business-units/reports (NEW-11 S5)
// GET lists saved custom-object reports (read for workspace members).
// POST creates a report — owner/admin DDL only (enforced in the
// service).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { createReport, listReports } from '@/lib/business-units/report-service';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const objectId = new URL(request.url).searchParams.get('objectId') ?? undefined;
    const result = await listReports({
      actor: { scope: actor.scope, actorId: actor.actorId, actorRole: actor.actorRole },
      objectId,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ reports: result.reports });
  });
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const result = await createReport({
      actor: { scope: actor.scope, actorId: actor.actorId, actorRole: actor.actorRole },
      name: typeof body.name === 'string' ? body.name : '',
      unitId:
        body.unitId === undefined
          ? null
          : body.unitId === null || body.unitId === ''
            ? null
            : typeof body.unitId === 'string'
              ? body.unitId
              : '',
      definition: body.definition,
      isShared: body.isShared === true,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ report: result.report }, { status: 201 });
  });
}
