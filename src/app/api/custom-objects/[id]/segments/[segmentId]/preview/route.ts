// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/custom-objects/[id]/segments/[segmentId]/
// preview (NEW-11 #255). COUNT ONLY: rebuilds the segment's F3 filter
// predicate against the object's current field definitions and counts
// matching records through the same bounded scan as the records
// browser (cap 10,000 — beyond that the count is refused honestly
// with too_large). The response contains ONLY { count,
// filterDefinition, computedAt } — no record lists, no messaging
// affordances: a segment is a definition and a count.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { previewSegmentCount } from '@/lib/custom-objects/segment-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; segmentId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, segmentId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await previewSegmentCount(actor, { objectId: id, segmentId });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      count: result.count,
      filterDefinition: result.filterDefinition,
      computedAt: result.computedAt,
    });
  });
}
