// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/business-units (NEW-11 S5, issue #255)
// GET lists the workspace's business units (read for all workspace
// members). POST creates a unit — owner/admin DDL only, and units
// are a WORKSPACE capability (personal scope is refused honestly).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { createBusinessUnit, listBusinessUnits } from '@/lib/business-units/business-unit-service';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await listBusinessUnits({
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      units: result.units,
      actorRole: actor.actorRole,
      scope: actor.scope.orgId ? 'workspace' : 'personal',
    });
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

    const result = await createBusinessUnit({
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : null,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ unit: result.unit }, { status: 201 });
  });
}
