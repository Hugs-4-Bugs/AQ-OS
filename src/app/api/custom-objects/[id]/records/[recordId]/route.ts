// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/PATCH/DELETE /api/custom-objects/[id]/records/
// [recordId] (NEW-11) GET fetches one record (read-all). PATCH/DELETE
// enforce the write rule: the record creator or owner/admin only — a
// member cannot modify another member's record (service-enforced).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { deleteRecord, getRecord, updateRecord } from '@/lib/custom-objects/record-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; recordId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, recordId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await getRecord({
      objectId: id,
      recordId,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ record: result.record });
  });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; recordId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, recordId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const result = await updateRecord({
      objectId: id,
      recordId,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      dataValues:
        body.dataValues && typeof body.dataValues === 'object' && !Array.isArray(body.dataValues)
          ? (body.dataValues as Record<string, unknown>)
          : {},
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ record: result.record });
  });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; recordId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, recordId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await deleteRecord({
      objectId: id,
      recordId,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ deleted: true });
  });
}
