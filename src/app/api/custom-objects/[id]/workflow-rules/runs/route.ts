// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/custom-objects/[id]/workflow-rules/runs
// (NEW-11 S2) Lists workflow run history for the object — workspace
// members (read-all). Filters: ?ruleId= (must belong to the object),
// bounded pagination ?limit (1-100, default 20) / ?offset. Run output
// JSON is parsed for the client.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { listRuns } from '@/lib/custom-objects/workflow-rule-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const url = new URL(request.url);
    const result = await listRuns({
      objectId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      ruleId: url.searchParams.get('ruleId') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
      offset: url.searchParams.get('offset') ?? undefined,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      runs: result.runs,
      total: result.total,
      limit: result.limit,
      offset: result.offset,
    });
  });
}
