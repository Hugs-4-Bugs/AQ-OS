// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/PATCH/DELETE /api/custom-objects/[id]/segments/
// [segmentId] (NEW-11 #255). GET resolves a segment visible to the
// caller (shared, or the caller's own). PATCH updates name/filters/
// isShared — owners/admins any segment (incl. sharing a personal
// one); a member only their own personal segment; filters are
// revalidated against the object's field definitions.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { deleteSegment, getSegment, updateSegment } from '@/lib/custom-objects/segment-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; segmentId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, segmentId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await getSegment(actor, { objectId: id, segmentId });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ segment: result.segment });
  });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; segmentId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, segmentId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const result = await updateSegment(actor, {
      objectId: id,
      segmentId,
      name: typeof body.name === 'string' ? body.name : undefined,
      filters: Array.isArray(body.filters) ? body.filters : undefined,
      isShared: typeof body.isShared === 'boolean' ? body.isShared : undefined,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ segment: result.segment });
  });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; segmentId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, segmentId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await deleteSegment(actor, { objectId: id, segmentId });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ deleted: true });
  });
}
