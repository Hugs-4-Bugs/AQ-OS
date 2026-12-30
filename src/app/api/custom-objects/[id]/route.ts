// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/PATCH/DELETE /api/custom-objects/[id] (NEW-11)
// GET returns the object with fields + record count. PATCH updates
// label/description/primaryField/isActive (apiName immutable).
// DELETE is guarded: with records it requires ?force=true and then
// ARCHIVES (never destroys data); hard delete only when empty.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  deleteCustomObject,
  getCustomObject,
  updateCustomObject,
  resolveWorkspaceActor,
} from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await getCustomObject({
      objectId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      object: result.object,
      fields: result.fields,
      recordCount: result.recordCount,
      actorRole: actor.actorRole,
    });
  });
}

export async function PATCH(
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

    const result = await updateCustomObject({
      objectId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      label: typeof body.label === 'string' ? body.label : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      primaryField:
        body.primaryField === null
          ? null
          : typeof body.primaryField === 'string'
            ? body.primaryField
            : undefined,
      isActive: typeof body.isActive === 'boolean' ? body.isActive : undefined,
      apiName: typeof body.apiName === 'string' ? body.apiName : undefined,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ object: result.object });
  });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const force = new URL(request.url).searchParams.get('force') === 'true';

    const result = await deleteCustomObject({
      objectId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      force,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      deleted: result.deleted === true,
      archived: result.archived === true,
    });
  });
}
