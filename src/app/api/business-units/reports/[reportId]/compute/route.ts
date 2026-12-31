// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/business-units/reports/[reportId]/compute
// (NEW-11 S5, issue #255)
//
// Computes a SAVED report on demand. The access boundary follows the
// report's unitId: a unit-scoped report is visible to that unit's
// members + owner/admin; a workspace-wide report (unitId null) is
// owner/admin only (all enforced in computeUnitRollup).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { computeUnitRollup, getReport } from '@/lib/business-units/report-service';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ reportId: string }> }
) {
  return withAuth(request, async (user) => {
    const { reportId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const actorShape = { scope: actor.scope, actorId: actor.actorId, actorRole: actor.actorRole };

    const loaded = await getReport({ reportId, actor: actorShape });
    if (!loaded.ok) return jsonError(loaded.error, loaded.code);

    const unitId = (loaded.report as { unitId?: string | null }).unitId ?? null;
    const definition = loaded.definition;

    const result = await computeUnitRollup(unitId, definition.objectId, definition, actorShape);
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ reportId, rollup: result.rollup });
  });
}
