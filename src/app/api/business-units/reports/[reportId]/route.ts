// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/PATCH/DELETE /api/business-units/reports/
// [reportId] (NEW-11 S5, issue #255) — GET is a workspace read;
// PATCH/DELETE are owner/admin DDL (enforced in the service).
// PATCH body: { name?, unitId?, definition?, isShared? } — sharing
// flips write the custom_object_report_shared audit event.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { deleteReport, getReport, updateReport } from '@/lib/business-units/report-service';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ reportId: string }> }
) {
  return withAuth(request, async (user) => {
    const { reportId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await getReport({
      reportId,
      actor: { scope: actor.scope, actorId: actor.actorId, actorRole: actor.actorRole },
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ report: result.report, definition: result.definition });
  });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ reportId: string }> }
) {
  return withAuth(request, async (user) => {
    const { reportId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const result = await updateReport({
      reportId,
      actor: { scope: actor.scope, actorId: actor.actorId, actorRole: actor.actorRole },
      name: typeof body.name === 'string' ? body.name : undefined,
      unitId:
        body.unitId === undefined
          ? undefined
          : body.unitId === null || body.unitId === ''
            ? null
            : typeof body.unitId === 'string'
              ? body.unitId
              : '',
      definition: body.definition,
      isShared: typeof body.isShared === 'boolean' ? body.isShared : undefined,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ report: result.report, sharedNow: result.sharedNow });
  });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ reportId: string }> }
) {
  return withAuth(request, async (user) => {
    const { reportId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await deleteReport({
      reportId,
      actor: { scope: actor.scope, actorId: actor.actorId, actorRole: actor.actorRole },
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ deleted: true });
  });
}
