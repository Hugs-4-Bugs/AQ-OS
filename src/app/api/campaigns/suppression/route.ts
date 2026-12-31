// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/campaigns/suppression (NEW-11 S4, #256)
// GET lists the workspace suppression list (bounded page); POST adds
// an entry with upsert semantics (re-adding returns
// alreadySuppressed: true). Owner/admin only (enforced in the service).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { addSuppressionEntry, listSuppressionEntries } from '@/lib/marketing-automation/suppression-service';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const search = new URL(request.url).searchParams;
    const result = await listSuppressionEntries({
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      limit: search.get('limit') ?? undefined,
      offset: search.get('offset') ?? undefined,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      entries: result.entries,
      total: result.total,
      limit: result.limit,
      offset: result.offset,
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

    const result = await addSuppressionEntry({
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      contactRef: typeof body.contactRef === 'string' ? body.contactRef : '',
      reason: typeof body.reason === 'string' ? body.reason : '',
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json(
      { entry: result.entry, alreadySuppressed: result.alreadySuppressed },
      { status: result.alreadySuppressed ? 200 : 201 }
    );
  });
}
