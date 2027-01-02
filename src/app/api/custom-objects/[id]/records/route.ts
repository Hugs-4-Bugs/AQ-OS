// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/custom-objects/[id]/records (NEW-11)
// GET lists records with filters (?filters= JSON array of
// {field,op,value}), sorting (createdAt/updatedAt) and bounded
// pagination (?limit 1-100, ?offset). Readable by ALL workspace
// members (read-all by design). POST creates a record — members create
// their own; viewers are read-only (service-enforced).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { createRecord, listRecords } from '@/lib/custom-objects/record-service';
import { jsonError, parseFiltersParam } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const url = new URL(request.url);
    const parsedFilters = parseFiltersParam(url.searchParams.get('filters'));
    if (!parsedFilters.ok) {
      return NextResponse.json({ error: parsedFilters.error }, { status: 400 });
    }

    const result = await listRecords({
      objectId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      filters: parsedFilters.filters,
      sortBy: url.searchParams.get('sortBy') ?? undefined,
      sortDir: url.searchParams.get('sortDir') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
      offset: url.searchParams.get('offset') ?? undefined,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      records: result.records,
      total: result.total,
      limit: result.limit,
      offset: result.offset,
    });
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

    const result = await createRecord({
      objectId: id,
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

    return NextResponse.json({ record: result.record }, { status: 201 });
  });
}
