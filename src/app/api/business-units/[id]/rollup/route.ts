// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/business-units/[id]/rollup (NEW-11 S5, #255)
//
// On-demand rollup computation for ONE unit. ACCESS BOUNDARY (enforced
// in the service): the unit's members and owners/admins only — a
// member of a different unit is forbidden. The computation is a
// bounded in-memory scan; no cross-object joins in v1.
//
// Body: { objectId, aggregation: 'count'|'sum'|'avg'|'breakdown',
//         field?, filters? }
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { computeUnitRollup } from '@/lib/business-units/report-service';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const result = await computeUnitRollup(
      id,
      typeof body.objectId === 'string' ? body.objectId : '',
      body,
      {
        scope: actor.scope,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
      }
    );
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ rollup: result.rollup });
  });
}
