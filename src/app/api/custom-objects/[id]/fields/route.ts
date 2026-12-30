// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/custom-objects/[id]/fields (NEW-11)
// GET lists the object's field definitions. POST adds a field with the
// guarded rule: a REQUIRED field cannot be added to an object that
// already has records (enforced in the service with an honest error).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import {
  addCustomObjectField,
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

    const object = await db.customObject.findFirst({
      where: { id, userId: actor.scope.userId, orgId: actor.scope.orgId },
    });
    if (!object) return jsonError('Custom object not found in this workspace.', 'not_found');

    const fields = await db.customObjectField.findMany({
      where: { objectId: object.id },
      orderBy: { createdAt: 'asc' },
    });
    return NextResponse.json({ fields, actorRole: actor.actorRole });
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

    const result = await addCustomObjectField({
      objectId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      field: {
        apiName: typeof body.apiName === 'string' ? body.apiName : '',
        label: typeof body.label === 'string' ? body.label : '',
        fieldType: typeof body.fieldType === 'string' ? body.fieldType : '',
        options: body.options,
        isRequired: body.isRequired === true,
        validation: body.validation,
      },
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ field: result.field }, { status: 201 });
  });
}
