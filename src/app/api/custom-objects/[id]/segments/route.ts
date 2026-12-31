// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/custom-objects/[id]/segments
// (NEW-11 #255). GET lists the segments visible to the caller (the
// workspace's shared segments + the caller's own personal ones).
// POST creates a segment — any member may create a PERSONAL one;
// only owners and admins may set isShared=true (service-enforced).
// Filters are validated against the object's real field definitions.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { createSegment, listSegments } from '@/lib/custom-objects/segment-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await listSegments(actor, id);
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ segments: result.segments });
  });
}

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

    const result = await createSegment(actor, {
      objectId: id,
      name: typeof body.name === 'string' ? body.name : '',
      // Every entry is re-validated honestly inside the service
      // (unknown fields / disallowed ops are rejected by name).
      filters: Array.isArray(body.filters) ? body.filters : undefined,
      isShared: typeof body.isShared === 'boolean' ? body.isShared : false,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ segment: result.segment }, { status: 201 });
  });
}
