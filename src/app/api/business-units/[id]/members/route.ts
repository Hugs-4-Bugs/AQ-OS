// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST/DELETE /api/business-units/[id]/members
// (NEW-11 S5, issue #255)
// GET lists unit members (workspace read). POST adds a member
// (?userId= via body {userId, role}) — the target must be an ACTIVE
// OrgMember of the same org. DELETE removes a member (?userId=).
// Both mutations are owner/admin DDL (enforced in the service).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  addUnitMember,
  listUnitMembers,
  removeUnitMember,
} from '@/lib/business-units/business-unit-service';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await listUnitMembers({
      unitId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ members: result.members });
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

    const result = await addUnitMember({
      unitId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      memberUserId: typeof body.userId === 'string' ? body.userId : '',
      role: typeof body.role === 'string' ? body.role : undefined,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ member: result.member }, { status: 201 });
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

    const memberUserId = new URL(request.url).searchParams.get('userId');
    const result = await removeUnitMember({
      unitId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      memberUserId: memberUserId ?? '',
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ removed: true });
  });
}
