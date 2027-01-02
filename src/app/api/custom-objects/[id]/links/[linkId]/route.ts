// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/PATCH/DELETE /api/custom-objects/[id]/links/
// [linkId] (NEW-11 #254). GET is readable by every workspace role.
// PATCH updates label/description/onDeletePolicy always; apiName,
// cardinality and relatedObjectId are immutable while link values
// exist (service-enforced). DELETE removes the link and all its
// values (detach semantics) — owner/admin DDL only.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { deleteLink, getLink, updateLink } from '@/lib/custom-objects/relationship-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; linkId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, linkId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await getLink(actor, { objectId: id, linkId });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ link: result.link });
  });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; linkId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, linkId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const result = await updateLink(actor, {
      objectId: id,
      linkId,
      label: typeof body.label === 'string' ? body.label : undefined,
      description:
        body.description === null
          ? null
          : typeof body.description === 'string'
            ? body.description
            : undefined,
      onDeletePolicy: typeof body.onDeletePolicy === 'string' ? body.onDeletePolicy : undefined,
      // Structural fields — immutable while link values exist; the
      // service rejects them honestly when they cannot be changed.
      apiName: typeof body.apiName === 'string' ? body.apiName : undefined,
      cardinality: typeof body.cardinality === 'string' ? body.cardinality : undefined,
      relatedObjectId: typeof body.relatedObjectId === 'string' ? body.relatedObjectId : undefined,
      relatedObjectType: typeof body.relatedObjectType === 'string' ? body.relatedObjectType : undefined,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ link: result.link });
  });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; linkId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, linkId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await deleteLink(actor, { objectId: id, linkId });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      deleted: true,
      detachedValueCount: result.detachedValueCount,
    });
  });
}
